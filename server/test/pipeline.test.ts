import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Converter } from '../src/convert.ts';
import type { Ingester } from '../src/ingest.ts';
import { Llm } from '../src/llm.ts';
import { Pipeline } from '../src/pipeline.ts';
import { loadConfig } from '../src/config.ts';
import { makeServer } from './helpers.ts';

function makeFolder(files: Record<string, string | Buffer>) {
  const dir = mkdtempSync(join(tmpdir(), 'wiki-source-'));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

/** 建一個來源、設好模型、掃描一次，等 pipeline 停下來。 */
async function runOnce(s: Awaited<ReturnType<typeof makeServer>>, files: Record<string, string | Buffer>) {
  const dir = makeFolder(files);
  await s.models.save({ name: '模型', baseUrl: 'http://llm/v1', model: 'm' });
  const source = await s.sources.save({ name: '共用文件', path: dir });
  await s.sources.scan(source.id);
  await s.sources.whenIdle();
  s.pipeline.kick();
  await s.pipeline.whenIdle();
  return { dir, source };
}
const stageOf = (s: Awaited<ReturnType<typeof makeServer>>) => Object.fromEntries(s.pipeline.items().map((i) => [i.key, i.stage]));
const NEW_KB = { choice: 'new', reason: '沒有講韌體的知識庫', new_kb: { name: 'fw-notes', title: '韌體筆記', description: '韌體相關的筆記', department: '韌體開發部', category: 'firmware' } };

test('pipeline：轉檔後分類到既有的知識庫；不支援與轉不了的檔案各自標明', async () => {
  const s = await makeServer();
  s.addKb('fw-boot', { title: '開機流程', description: '韌體開機階段' });
  s.model.reply = () => '好的，結果如下：\n```json\n{"choice": "kb:fw-boot", "reason": "在講開機"}\n```';
  await runOnce(s, { 'boot.md': '# 開機流程\n先初始化時脈。', 'reg.csv': 'addr,name\n0x00,CTRL\n', 'old.doc': 'x', 'photo.png': Buffer.from([0x89, 0x50, 0, 0, 1]), 'bad.pdf': Buffer.from([0, 1, 2]) });

  assert.deepEqual(stageOf(s), { 'bad.pdf': 'failed', 'boot.md': 'done', 'old.doc': 'failed', 'photo.png': 'skipped', 'reg.csv': 'done' });
  const items = Object.fromEntries(s.pipeline.items().map((i) => [i.key, i]));
  assert.equal(items['boot.md'].kb, 'fw-boot');
  assert.equal(items['boot.md'].text, items['boot.md'].original, '本來就是文字的檔案不用轉');
  assert.match(readFileSync(join(s.dataDir, items['reg.csv'].text!), 'utf8'), /\| 0x00 \| CTRL \|/, 'csv 由 to-markdown 轉成表格');
  assert.match(items['old.doc'].error!, /舊格式.*另存成 \.docx/);
  assert.match(items['bad.pdf'].error!, /不是 PDF/);
  assert.match(items['photo.png'].error!, /不支援 \.png/);
  const asked = s.model.prompts.filter((p) => p.includes('## 要分類的文件'));
  assert.equal(asked.length, 2, '只有轉成功的文件才問模型');
  assert.match(asked[0], /kb:fw-boot｜開機流程/);
  assert.match(asked.find((p) => p.includes('boot.md'))!, /先初始化時脈/);
});

test('pipeline：沒有合適的知識庫時提案，批准後建立知識庫，文件往下走', async () => {
  const s = await makeServer();
  const token = await s.signUp('admin', '韌體開發部');
  // 第一份提出新知識庫，之後的文件看得到這個提案，就加入它
  s.model.reply = (prompt) => JSON.stringify(/proposal:[0-9a-f]{8}/.test(prompt) ? { choice: prompt.match(/proposal:[0-9a-f]{8}/)![0], reason: '同一個主題' } : NEW_KB);
  await runOnce(s, { 'a.md': '韌體 A', 'b.md': '韌體 B', 'c.md': '韌體 C' });

  let status = (await s.call('GET', '/api/admin/pipeline', { token })).json.pipeline;
  assert.equal(status.stages.approval, 3);
  assert.equal(status.proposals.length, 1, '三份文件只產生一個提案');
  const proposal = status.proposals[0];
  assert.deepEqual([proposal.name, proposal.department, proposal.confidentiality, proposal.waiting], ['fw-notes', '韌體開發部', 'internal', 3]);

  const bad = await s.call('POST', `/api/admin/pipeline/proposals/${proposal.id}/approve`, { token, body: { name: 'FW Notes' } });
  assert.equal(bad.status, 400);
  assert.equal((await s.call('GET', '/api/admin/pipeline', { token })).json.pipeline.proposals.length, 1, '欄位不合格時提案還在');

  const ok = await s.call('POST', `/api/admin/pipeline/proposals/${proposal.id}/approve`, { token, body: { title: '韌體筆記（改過）' } });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.kb.title, '韌體筆記（改過）');
  assert.equal(ok.json.kb.owner, 'admin');
  assert.equal(existsSync(join(s.dataDir, 'kbs', 'fw-notes', 'kb.json')), true);
  await s.pipeline.whenIdle();
  status = (await s.call('GET', '/api/admin/pipeline', { token })).json.pipeline;
  assert.deepEqual([status.stages.approval, status.stages.done, status.proposals.length], [0, 3, 0]);
  assert.equal(s.pipeline.items().every((i) => i.kb === 'fw-notes'), true);
});

test('pipeline：提案可以改放到既有知識庫，或整個不收', async () => {
  const s = await makeServer();
  const token = await s.signUp('admin', '韌體開發部');
  s.model.reply = () => JSON.stringify(NEW_KB);
  await runOnce(s, { 'a.md': '韌體 A' });
  s.addKb('other');
  const first = s.pipeline.status().proposals[0];
  assert.equal((await s.call('POST', `/api/admin/pipeline/proposals/${first.id}/assign`, { token, body: { kb: 'nope' } })).status, 400);
  assert.equal((await s.call('POST', `/api/admin/pipeline/proposals/${first.id}/assign`, { token, body: { kb: 'other' } })).status, 200);
  await s.pipeline.whenIdle();
  assert.deepEqual(s.pipeline.items().map((i) => [i.stage, i.kb]), [['done', 'other']]);
  assert.equal((await s.call('POST', `/api/admin/pipeline/proposals/${first.id}/reject`, { token })).status, 404, '處理過的提案不能再處理');
});

test('pipeline：模型答非所問算這份文件失敗，可以重試；模型連不上則整條停下、文件不算失敗', async () => {
  const s = await makeServer();
  s.addKb('fw-boot');
  s.model.reply = () => '我不知道';
  await runOnce(s, { 'a.md': '內容' });
  assert.deepEqual(stageOf(s), { 'a.md': 'failed' });
  assert.match(s.pipeline.status().failed[0].error!, /模型的回答不是 JSON/);
  assert.equal(s.model.prompts.length, 2, '答錯會再問一次');

  s.model.reply = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  assert.equal(s.pipeline.retry(), 1);
  await s.pipeline.whenIdle();
  assert.deepEqual(stageOf(s), { 'a.md': 'classify' });
  assert.match(s.pipeline.status().blocked!, /連不上模型端點「模型」：ECONNREFUSED/);

  s.model.reply = () => '{"choice":"kb:fw-boot","reason":"r"}';
  s.pipeline.resume();
  await s.pipeline.whenIdle();
  assert.deepEqual(stageOf(s), { 'a.md': 'done' });
  assert.equal(s.pipeline.status().blocked, null);
});

test('pipeline：沒有模型時停在分類並說明；重啟後從停下的地方繼續；內容更新的文件留在原本的知識庫', async () => {
  const s = await makeServer();
  s.addKb('fw-boot');
  const dir = makeFolder({ 'a.md': '第一版' });
  const source = await s.sources.save({ name: '來源', path: dir });
  const scan = async () => { await s.sources.scan(source.id); await s.sources.whenIdle(); };
  await scan();
  s.pipeline.kick();
  await s.pipeline.whenIdle();
  assert.deepEqual(stageOf(s), { 'a.md': 'classify' });
  assert.match(s.pipeline.status().blocked!, /還沒有設定模型端點/);

  // 模擬重啟：用同一個資料夾建立新的 pipeline
  await s.models.save({ name: '模型', baseUrl: 'http://llm/v1', model: 'm' });
  s.model.reply = () => '{"choice":"kb:fw-boot","reason":"r"}';
  const fakeFetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: s.model.reply('') } }] }))) as unknown as typeof fetch;
  const again = new Pipeline({ store: s.store, sources: s.sources, catalog: s.catalog, converter: new Converter(s.store, loadConfig()), llm: new Llm(s.models, fakeFetch), ingester: { ingest: async () => ({ created: [], updated: [], summary: '', checkNotes: [], tests: 0, unchanged: true }) } as unknown as Ingester, departments: () => [] });
  again.kick();
  await again.whenIdle();
  assert.deepEqual(again.items().map((i) => [i.stage, i.kb, i.revision]), [['done', 'fw-boot', 1]]);

  writeFileSync(join(dir, 'a.md'), '第二版');
  await scan();
  s.model.reply = () => { throw new Error('不應該再問模型'); };
  again.kick();
  await again.whenIdle();
  assert.deepEqual(again.items().map((i) => [i.stage, i.kb, i.revision]), [['done', 'fw-boot', 2]]);
});
