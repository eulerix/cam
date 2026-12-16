// Python 执行器：为算法模块/基准脚本提供统一入口。
// - worker 模式：常驻进程，适合产线与基准测试（避免每次 200~400ms 的解释器启动开销）；
// - oneshot 模式：一次性进程，适合临时排查与不持有长连接的脚本。
'use strict';

const { spawn } = require('node:child_process');

const WORKER_CODE = `
import sys, json, base64, cv2, numpy as np, os, time, traceback
inp = sys.stdin.buffer
out = sys.stdout
while True:
    header = inp.readline()
    if not header: break
    try:
        size = int(header.strip())
        raw = inp.read(size)
        req = json.loads(raw.decode('utf-8'))
        scope = {'json': json, 'base64': base64, 'cv2': cv2, 'np': np, 'os': os, 'time': time}
        exec(req['script'], scope)
        result = scope.get('result')
        payload = json.dumps({'id': req['id'], 'result': result}, ensure_ascii=False).encode('utf-8')
    except Exception as e:
        payload = json.dumps({'id': req.get('id'), 'error': str(e), 'trace': traceback.format_exc()}, ensure_ascii=False).encode('utf-8')
    out.write(str(len(payload)) + '\\n')
    out.flush()
    out.buffer.write(payload)
    out.buffer.write(b'\\n')
    out.flush()
`;

const ONESHOT_CODE = `
import sys, json
exec(sys.stdin.read())
sys.stdout.write(json.dumps(result, ensure_ascii=False))
`;

function parseJson(text, label) {
  try { return JSON.parse(text); }
  catch (e) { throw new Error(`${label} 返回的不是合法 JSON：${e.message}；原文：${String(text).slice(0, 200)}`); }
}

function createWorkerRunner(options = {}) {
  const python = options.python || process.env.VF_PYTHON || 'python';
  const defaultTimeout = options.timeoutMs || 60000;
  const child = spawn(python, ['-u', '-c', WORKER_CODE], { windowsHide: true });
  let buffer = Buffer.alloc(0);
  let expected = null;
  let stderr = '';
  let taskId = 0;
  const pending = new Map();
  let closed = false;

  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
  child.stdout.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (expected === null) {
        const newline = buffer.indexOf(10);
        if (newline < 0) return;
        expected = Number(buffer.slice(0, newline).toString().trim());
        buffer = buffer.slice(newline + 1);
      }
      if (!Number.isFinite(expected) || buffer.length < expected + 1) return;
      const line = buffer.slice(0, expected).toString('utf8');
      buffer = buffer.slice(expected + 1);
      expected = null;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const task = pending.get(message.id);
      if (!task) continue;
      pending.delete(message.id);
      clearTimeout(task.timer);
      if (message.error) {
        const trace = String(message.trace || '').trim().split('\n').slice(-4).join(' | ');
        task.reject(new Error(trace ? `${message.error}（${trace}）` : message.error));
      } else task.resolve(message.result);
    }
  });
  const failAll = error => {
    for (const task of pending.values()) {
      clearTimeout(task.timer);
      task.reject(error);
    }
    pending.clear();
  };
  child.on('error', failAll);
  child.on('exit', code => { closed = true; failAll(new Error(`Python 算法进程退出（${code}）：${stderr.trim().split('\n').pop() || ''}`)); });

  const run = script => new Promise((resolve, reject) => {
    if (closed) return reject(new Error('Python 算法进程已退出'));
    const id = ++taskId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Python 算法脚本超时（${defaultTimeout}ms）`));
    }, defaultTimeout);
    pending.set(id, { resolve, reject, timer });
    const payload = Buffer.from(JSON.stringify({ id, script }), 'utf8');
    child.stdin.write(String(payload.length) + '\n');
    child.stdin.write(payload);
  });
  run.close = () => {
    closed = true;
    try { child.kill(); } catch { /* ignore */ }
  };
  run.python = python;
  return run;
}

function createOneShotRunner(options = {}) {
  const python = options.python || process.env.VF_PYTHON || 'python';
  const timeout = options.timeoutMs || 60000;
  const run = script => new Promise((resolve, reject) => {
    const child = spawn(python, ['-u', '-c', ONESHOT_CODE], { windowsHide: true });
    let stdout = '', stderr = '';
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(reject, new Error(`Python 算法脚本超时（${timeout}ms）`));
    }, timeout);
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', e => finish(reject, e));
    child.on('close', code => {
      if (code !== 0) return finish(reject, new Error(stderr.trim().split('\n').slice(-3).join(' ') || `Python 退出码 ${code}`));
      try { finish(resolve, parseJson(stdout.trim(), 'Python 算法脚本')); }
      catch (e) { finish(reject, e); }
    });
    child.stdin.end(script);
  });
  run.close = () => {};
  run.python = python;
  return run;
}

// kernel 已内置常驻 worker 时直接复用，避免再起一个解释器。
function createKernelRunner(kernel, options = {}) {
  return script => kernel.runPythonWorker(script, options.timeoutMs || 60000);
}

function createScriptRunner(options = {}) {
  if (options.kernel) return createKernelRunner(options.kernel, options);
  if (options.mode === 'oneshot') return createOneShotRunner(options);
  return createWorkerRunner(options);
}

module.exports = { createScriptRunner, createWorkerRunner, createOneShotRunner, createKernelRunner };
