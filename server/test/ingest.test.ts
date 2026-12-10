import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeServer, pageBlock } from './helpers.ts';

type Server = Awaited<ReturnType<typeof makeServer>>;

/** 一個知識庫、一個來源，模型一律把文件分到這個知識庫。 */
async function setUp(files: Record<string, string>) {
  const s = await makeServer();
  s.addKb('fw-boot');
  s.model.reply = () => '{"choice":"kb:fw-boot","reason":"r"}';
  await s.models.save({ name: '模型', baseUrl: 'http://llm/v1', model: 'm' });
  const dir = mkdtempSync(join(tmpdir(), 'wiki-source-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  const source = await s.sources.save({ name: '來源', path: dir });
  const kbRoot = join(s.dataDir, 'kbs', 'fw-boot');
  return { s, dir, source, kbRoot };
}
async function scanAndRun(s: Server, sourceId: string) {
  await s.sources.scan(sourceId);
  await s.sources.whenIdle();
  s.pipeline.kick();
  await s.pipeline.whenIdle();
}
const git = (root: string, ...args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }).stdout.trim();
const sourceIn = (prompt: string) => /來源：(raw\/\S+?)（/.exec(prompt)![1]!;

test('寫入知識庫：作者寫頁面、檢查者修正並出檢索測試，使用者看得到更新摘要', async () => {
  const { s, source, kbRoot } = await setUp({ 'boot.md': '# 開機流程\n先初始化時脈，再載入韌體。\n' });
  const token = await s.signUp('admin', '韌體開發部');
  s.model.author = (prompt) => `${pageBlock('boot/flow', sourceIn(prompt), '先初始化時脈，再載入韌體，最後校正溫度。')}\n=== SUMMARY: 新增開機流程的說明 ===`;
  let checkerSaw = '';
  s.model.checker = (prompt) => {
    checkerSaw = prompt;
    return `${pageBlock('boot/flow', `raw/${source.id}/boot.md`, '先初始化時脈，再載入韌體。')}\n=== NOTE: 刪掉「最後校正溫度」，原文沒有 ===\n=== TEST: 測試,開機 ===`;
  };
  await scanAndRun(s, source.id);

  const item = s.pipeline.items()[0];
  assert.equal(item.stage, 'done');
  assert.deepEqual(item.pages, { created: ['boot/flow'], updated: [] });
  assert.deepEqual(item.checkNotes, ['boot/flow：刪掉「最後校正溫度」，原文沒有']);
  assert.match(checkerSaw, /== 來源引用 raw\/\w+\/boot\.md:L1-L1（第 1-1 行）==\n    1  # 開機流程/, '檢查者拿到引用位置的原文');

  const page = readFileSync(join(kbRoot, 'wiki', 'boot', 'flow.md'), 'utf8');
  assert.equal(page.includes('校正溫度'), false, '檢查者的修正有寫進去');
  assert.match(page, /^updated: \d{4}-\d{2}-\d{2}$/m, 'updated 由 llm-wiki 蓋上');
  assert.equal(git(kbRoot, 'status', '--porcelain'), '', '知識庫沒有留下未提交的變更');
  const log = git(kbRoot, 'log', '--format=%s');
  assert.match(log, /^test: add #1 測試,開機\nedit: 檢查 raw\/\w+\/boot\.md：.*\ningest: raw\/\w+\/boot\.md /);

  const kb = (await s.call('GET', '/api/kbs/fw-boot', { token })).json.kb;
  assert.equal(kb.pages, 1);
  assert.deepEqual(kb.updates.map((u: { source: string; summary: string; created: string[] }) => [u.source, u.summary, u.created]), [['boot.md', '新增開機流程的說明', ['boot/flow']]]);
  assert.equal((await s.call('GET', '/api/admin/pipeline', { token })).json.pipeline.stages.done, 1);
});

test('寫入知識庫：頁面沒通過檢查時把錯誤交回給模型修正；一直不過就還原並標成失敗', async () => {
  const { s, source, kbRoot } = await setUp({ 'a.md': '# A\n內容\n' });
  let calls = 0;
  s.model.author = () => { calls += 1; return calls === 1 ? '=== FILE: wiki/notes/bad.md ===\n沒有欄位的頁面\n=== END ===' : pageBlock('notes/fixed', `raw/${source.id}/a.md`); };
  await scanAndRun(s, source.id);
  assert.equal(s.pipeline.items()[0].stage, 'failed', '之後只補了新頁面，壞掉的那頁還在，所以一直不過');
  assert.equal(calls, 3, '最多試三次');
  assert.match(s.model.prompts.find((p) => p.includes('沒有 commit'))!, /\[錯誤\] wiki\/notes\/bad\.md/, '錯誤訊息原樣交回給模型');
  assert.match(s.pipeline.status().failed[0].error!, /連續沒有通過檢查，已還原/);
  assert.equal(s.pipeline.status().failed[0].failedAt, 'ingest');
  assert.equal(git(kbRoot, 'status', '--porcelain', '--', 'wiki'), '', '失敗後 wiki/ 還原了');

  s.model.author = (prompt) => (prompt.includes('沒有 === FILE') ? pageBlock('notes/a', `raw/${source.id}/a.md`) : '這是我的想法，沒有照格式');
  s.pipeline.retry();
  await s.pipeline.whenIdle();
  assert.deepEqual(s.pipeline.items().map((i) => [i.stage, i.pages?.created]), [['done', ['notes/a']]], '重試時先答錯格式、被提醒後寫對');
});

test('寫入知識庫：同一個知識庫依序處理；模型可以先要求讀既有頁面；路徑不合格會被擋', async () => {
  const { s, source, kbRoot } = await setUp({ 'a.md': '# A\n甲\n', 'b.md': '# B\n乙\n' });
  const order: string[] = [];
  s.model.author = (prompt) => {
    if (prompt.startsWith('開始處理來源')) {
      order.push(sourceIn(prompt));
      return order.length === 1 ? pageBlock('notes/shared', sourceIn(prompt), '甲') : '=== READ: wiki/notes/shared.md ===\n=== READ: ../kb.json ===';
    }
    if (prompt.includes('== wiki/notes/shared.md ==')) {
      assert.match(prompt, /\n甲\n/, '讀得到第一份寫的頁面');
      assert.match(prompt, /== \.\.\/kb\.json ==\n（沒有這個檔案）/, '不能讀 wiki 以外的檔案');
      return '=== FILE: wiki/../escape.md ===\nx\n=== END ===';
    }
    return pageBlock('notes/second', `raw/${source.id}/b.md`, '乙');
  };
  await scanAndRun(s, source.id);
  assert.deepEqual(order, [`raw/${source.id}/a.md`, `raw/${source.id}/b.md`]);
  assert.deepEqual(s.pipeline.items().map((i) => [i.key, i.stage]).sort(), [['a.md', 'done'], ['b.md', 'done']]);
  assert.match(s.model.prompts.find((p) => p.includes('escape.md'))!, /路徑「wiki\/\.\.\/escape\.md」不合格/);
  assert.deepEqual(git(kbRoot, 'ls-files', 'wiki/notes').split('\n'), ['wiki/notes/second.md', 'wiki/notes/shared.md']);
});

test('寫入知識庫：來源內容更新時進入更新模式；模型連不上時知識庫還原、文件留在原地', async () => {
  const { s, dir, source, kbRoot } = await setUp({ 'a.md': '# A\n第一版\n' });
  s.model.author = (prompt) => pageBlock('notes/a', sourceIn(prompt), '第一版');
  await scanAndRun(s, source.id);

  writeFileSync(join(dir, 'a.md'), '# A\n第二版\n');
  s.model.author = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };
  await scanAndRun(s, source.id);
  assert.equal(s.pipeline.items()[0].stage, 'ingest');
  assert.match(s.pipeline.status().blocked!, /ECONNRESET/);
  assert.equal(git(kbRoot, 'status', '--porcelain', '--', 'wiki', '.kb'), '');

  let updatePrompt = '';
  s.model.author = (prompt) => { updatePrompt = prompt; return `${pageBlock('notes/a', `raw/${source.id}/a.md`, '第二版')}\n=== SUMMARY: 內容改成第二版 ===`; };
  s.pipeline.resume();
  await s.pipeline.whenIdle();
  assert.match(updatePrompt, /^開始更新來源：/);
  assert.deepEqual(s.pipeline.items()[0].pages, { created: [], updated: ['notes/a'] });
  assert.deepEqual(s.pipeline.updatesOf('fw-boot').map((u) => u.summary), ['內容改成第二版', '新增 1 頁']);
  assert.match(readFileSync(join(kbRoot, 'wiki', 'notes', 'a.md'), 'utf8'), /第二版/);
});
