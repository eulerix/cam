// 记录存储校验：分片文件行数 / 索引聚合 / db.json 是否已瘦身。
// 用法：node scripts/verify-records.mjs [数据目录]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.resolve(process.argv[2] || path.join(ROOT, 'data'));
const RECORDS = path.join(DATA, 'records');

const problems = [];
const info = (label, value) => console.log(`${label}: ${value}`);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const db = readJson(path.join(DATA, 'db.json'), {});
const index = readJson(path.join(RECORDS, 'index.json'), null);
const files = fs.existsSync(RECORDS)
  ? fs.readdirSync(RECORDS).filter(f => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort()
  : [];

let lines = 0;
let badLines = 0;
let fileOk = 0;
let fileNg = 0;
let fileDefects = 0;
for (const file of files) {
  for (const line of fs.readFileSync(path.join(RECORDS, file), 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const record = JSON.parse(line);
      lines += 1;
      if (record.decision === 'OK') fileOk += 1; else fileNg += 1;
      fileDefects += record.defects || 0;
    } catch { badLines += 1; }
  }
}

info('数据目录', DATA);
info('分片文件', files.length ? files.join(', ') : '（无）');
info('记录行数', lines);
info('损坏行', badLines);
if (badLines > 0) problems.push(`存在 ${badLines} 行无法解析的记录`);

const legacy = Array.isArray(db.records) ? db.records.length : 0;
info('db.json 内残留记录', legacy);
if (legacy > 0) problems.push(`db.json 仍有 ${legacy} 条记录未迁移`);

if (!index) {
  problems.push('缺少 records/index.json 索引');
} else {
  info('索引 total/ok/ng/defects', `${index.total}/${index.ok}/${index.ng}/${index.defects}`);
  if (index.total !== lines) problems.push(`索引总数 ${index.total} 与文件行数 ${lines} 不一致`);
  if (index.ok !== fileOk) problems.push(`索引 OK ${index.ok} 与文件 OK ${fileOk} 不一致`);
  if (index.ng !== fileNg) problems.push(`索引 NG ${index.ng} 与文件 NG ${fileNg} 不一致`);
  if (index.defects !== fileDefects) problems.push(`索引缺陷 ${index.defects} 与文件缺陷 ${fileDefects} 不一致`);
}

if (problems.length) {
  console.error('\n校验失败：');
  for (const item of problems) console.error(` - ${item}`);
  process.exit(1);
}
console.log('\n校验通过：分片记录与索引一致，db.json 已瘦身。');
