// 自动运行：串行“取新帧→检测→记录→PLC”，同一帧不重复计数。
module.exports = (k) => {
  const { route, state, db } = k;
  const auto = {
    running: false, timer: null, intervalMs: 2000, recipeId: 'default',
    count: 0, ok: 0, ng: 0, errors: 0, warnings: 0, consecutiveErrors: 0,
    startedAt: null, lastError: null, lastWarning: null, lastFrameId: 0,
    waiting: false, inFlight: false, epoch: 0, allowInitial: false
  };
  const MAX_CONSECUTIVE_ERRORS = 5;

  const summary = () => ({
    running: auto.running, intervalMs: auto.intervalMs, recipeId: auto.recipeId,
    count: auto.count, ok: auto.ok, ng: auto.ng, errors: auto.errors, warnings: auto.warnings,
    consecutiveErrors: auto.consecutiveErrors, startedAt: auto.startedAt,
    lastError: auto.lastError, lastWarning: auto.lastWarning,
    lastFrameId: auto.lastFrameId, waiting: auto.waiting, inFlight: auto.inFlight,
    maxConsecutiveErrors: MAX_CONSECUTIVE_ERRORS
  });

  function stopInternal(reason) {
    auto.running = false;
    auto.epoch++;
    if (auto.timer) clearTimeout(auto.timer);
    auto.timer = null;
    auto.waiting = false;
    if (reason) auto.lastError = reason;
  }

  async function tick() {
    if (!auto.running) return;
    if (auto.inFlight) return;
    auto.inFlight = true;
    const epoch = auto.epoch;
    let scheduleNext = true;
    try {
      const recipe = k.recipeFor(auto.recipeId);
      const candidate = await k.nextAutoFrame({ afterFrameId: auto.lastFrameId, allowCurrent: auto.allowInitial });
      if (!candidate.isNew) {
        auto.waiting = true;
        scheduleNext = true;
        return;
      }
      auto.waiting = false;
      auto.lastFrameId = candidate.frame.id;
      if (!candidate.initial) auto.allowInitial = false;
      const image = candidate.frame.image;
      const options = { frame: candidate.frame, trigger: 'auto', source: k.recordSourceOf(candidate.frame) };
      const record = recipe.operators?.some(o => o.id === 'yolo')
        ? await k.inspectWithYOLO(image, recipe, options)
        : await k.inspectAndStore(image, recipe, options);
      // 停止瞬间已在执行的 OpenCV 调用无法中断：允许落库，但不再计入本轮统计。
      if (epoch === auto.epoch && auto.running) {
        auto.count++;
        if (record.decision === 'OK') auto.ok++; else auto.ng++;
        auto.consecutiveErrors = 0;
        auto.allowInitial = false;
        auto.lastError = null;
        if (record.warnings?.length) {
          auto.warnings++;
          auto.lastWarning = record.warnings.join('；');
        } else {
          auto.lastWarning = null;
        }
      }
    } catch (e) {
      if (epoch === auto.epoch) {
        auto.errors++;
        auto.consecutiveErrors++;
        auto.lastError = e.message;
        if (auto.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
          stopInternal(`连续失败 ${auto.consecutiveErrors} 次，自动运行已停止：${e.message}`);
          scheduleNext = false;
        }
      }
    } finally {
      auto.inFlight = false;
      if (auto.running && scheduleNext) {
        auto.timer = setTimeout(tick, auto.intervalMs);
        if (auto.timer.unref) auto.timer.unref();
      }
    }
  }

  route('post', '/api/auto/start', (req, res) => {
    try {
      const recipeId = req.body.recipeId || auto.recipeId;
      k.recipeFor(recipeId); // 不存在直接 409，绝不静默切换到第一个配方。
      if (auto.running) return res.status(409).json({ error: '自动运行已在执行，请先停止再修改配方或间隔', ...summary() });
      auto.intervalMs = Math.max(300, Number(req.body.intervalMs || auto.intervalMs));
      auto.recipeId = recipeId;
      auto.running = true;
      auto.epoch++;
      auto.count = 0; auto.ok = 0; auto.ng = 0; auto.errors = 0; auto.warnings = 0;
      auto.consecutiveErrors = 0; auto.lastError = null; auto.lastWarning = null;
      auto.lastFrameId = state.frame.id || 0;
      auto.allowInitial = Boolean(state.frame.id && !db.records.some(r => r.frameId === state.frame.id));
      auto.waiting = false; auto.startedAt = new Date().toISOString();
      auto.timer = setTimeout(tick, 0);
      if (auto.timer.unref) auto.timer.unref();
      res.json({ accepted: true, ...summary() });
    } catch (e) { res.status(e.status || 400).json({ error: e.message, ...summary() }); }
  });

  route('post', '/api/auto/stop', (_req, res) => {
    stopInternal(null);
    res.json({ accepted: true, ...summary() });
  });

  route('get', '/api/auto/status', (_req, res) => res.json(summary()));

  k.onShutdown?.(() => stopInternal(null));
};
