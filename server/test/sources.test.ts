import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Sources } from '../src/sources.ts';
import { JsonStore } from '../src/store.ts';
import { makeServer } from './helpers.ts';

/** 建一個有幾份文件的來源資料夾。 */
function makeFolder(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'wiki-source-'));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

test('掃描：取回新文件，第二次只處理有變動的，刪掉的標成移除', async () => {
  const s = await makeServer();
  const token = await s.signUp('admin', '韌體開發部');
  const dir = makeFolder({ 'a.txt': 'alpha', 'sub/b.md': 'beta', 'sub/~$b.md': '暫存檔', '.hidden': 'x', 'c.bin': 'skip me' });
  const created = await s.call('POST', '/api/admin/sources', { token, body: { name: '共用文件', path: dir, extensions: 'TXT, .md', intervalMinutes: 30 } });
  assert.equal(created.status, 201);
  const { id } = created.json.source;
  assert.deepEqual(created.json.source.extensions, ['md', 'txt']);

  assert.equal((await s.call('POST', `/api/admin/sources/${id}/scan`, { token })).status, 201);
  await s.sources.whenIdle();
  let run = (await s.call('GET', '/api/admin/runs', { token })).json.runs[0];
  assert.equal(run.state, 'done');
  assert.deepEqual(run.counts, { found: 2, added: 2, changed: 0, unchanged: 0, removed: 0, fetched: 2, failed: 0 });
  const docs = (await s.call('GET', `/api/admin/sources/${id}/docs`, { token })).json;
  assert.deepEqual(docs.docs.map((d: { key: string }) => d.key), ['a.txt', 'sub/b.md']);
  assert.equal(docs.docs[0].revision, 1);
  assert.equal(readFileSync(join(s.dataDir, docs.docs[0].original), 'utf8'), 'alpha', '原始檔複製進資料夾');
  assert.match(docs.docs[0].original, /^originals\/[0-9a-f]{2}\/[0-9a-f]{64}\.txt$/);

  // 改一份、刪一份、加一份
  writeFileSync(join(dir, 'a.txt'), 'alpha v2');
  rmSync(join(dir, 'sub/b.md'));
  writeFileSync(join(dir, 'd.txt'), 'delta');
  await s.sources.scan(id);
  await s.sources.whenIdle();
  run = s.sources.runs()[0];
  assert.deepEqual(run.counts, { found: 2, added: 1, changed: 1, unchanged: 0, removed: 1, fetched: 2, failed: 0 });
  const after = s.sources.docs(id).docs;
  assert.deepEqual(after.map((d) => [d.key, d.status, d.revision]), [['a.txt', 'waiting', 2], ['d.txt', 'waiting', 1], ['sub/b.md', 'removed', 1]]);
  assert.deepEqual(s.sources.list()[0].docs, { waiting: 2, failed: 0, removed: 1 });

  // 沒有變動就不重新取回；只有修改時間變了、內容沒變，不算變動
  utimesSync(join(dir, 'd.txt'), new Date(), new Date(Date.now() + 60_000));
  await s.sources.scan(id);
  await s.sources.whenIdle();
  assert.deepEqual(s.sources.runs()[0].counts, { found: 2, added: 0, changed: 0, unchanged: 2, removed: 0, fetched: 1, failed: 0 });
  assert.equal(s.sources.docs(id).docs[1].revision, 1);
});

test('掃描：來源連不上時整次失敗，不會把文件誤標成移除', async () => {
  const s = await makeServer();
  const dir = makeFolder({ 'a.txt': 'alpha' });
  const source = await s.sources.save({ name: '來源', path: dir });
  await s.sources.scan(source.id);
  await s.sources.whenIdle();
  rmSync(dir, { recursive: true });
  await s.sources.scan(source.id);
  await s.sources.whenIdle();
  const run = s.sources.runs()[0];
  assert.equal(run.state, 'failed');
  assert.match(run.error ?? '', /伺服器讀不到/);
  assert.equal(s.sources.docs(source.id).docs[0].status, 'waiting');
});

test('續跑：後端中途被關掉，重啟後把沒做完的掃描接著做', async () => {
  const dir = makeFolder({ 'a.txt': 'alpha', 'b.txt': 'beta' });
  const dataDir = mkdtempSync(join(tmpdir(), 'wiki-server-'));
  const first = new Sources(new JsonStore(dataDir));
  const source = await first.save({ name: '來源', path: dir });
  // 模擬「掃描到一半被關掉」：紀錄停在進行中，其中一份已經取回
  await first.scan(source.id);
  await first.whenIdle();
  const store = new JsonStore(dataDir);
  const runs = store.read<{ runs: { state: string; finishedAt: string | null }[] }>('runs.json', { runs: [] });
  runs.runs[0].state = 'running';
  runs.runs[0].finishedAt = null;
  store.write('runs.json', runs);
  const docs = store.read<{ docs: Record<string, unknown> }>(`source-docs/${source.id}.json`, { docs: {} });
  delete docs.docs['b.txt'];
  store.write(`source-docs/${source.id}.json`, docs);

  const second = new Sources(new JsonStore(dataDir));
  await second.start();
  second.stop();
  await second.whenIdle();
  const [resumed, old] = second.runs();
  assert.equal(old.state, 'interrupted');
  assert.equal(resumed.trigger, 'resume');
  assert.deepEqual(resumed.counts, { found: 2, added: 1, changed: 0, unchanged: 1, removed: 0, fetched: 1, failed: 0 }, '已經取回的不重做');
});

test('排程：到期的來源才掃描；間隔 0 或停用的不掃描', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'wiki-server-'));
  let now = Date.parse('2026-01-01T00:00:00Z');
  const sources = new Sources(new JsonStore(dataDir), () => new Date(now));
  const dir = makeFolder({ 'a.txt': 'alpha' });
  const auto = await sources.save({ name: '自動', path: dir, intervalMinutes: 10 });
  await sources.save({ name: '手動', path: dir, intervalMinutes: 0 });
  await sources.save({ name: '停用', path: dir, intervalMinutes: 10, enabled: false });
  assert.deepEqual((await sources.tick()).map((r) => r.sourceId), [auto.id], '還沒掃描過的馬上掃描');
  await sources.whenIdle();
  now += 9 * 60_000;
  assert.equal((await sources.tick()).length, 0);
  now += 60_000;
  assert.equal((await sources.tick()).length, 1);
  await sources.whenIdle();
});

test('資料來源：欄位檢查、權限、掃描中不能重複掃描', async () => {
  const s = await makeServer();
  const admin = await s.signUp('admin', '韌體開發部');
  const user = await s.signUp('user1', '韌體開發部', admin);
  const dir = makeFolder({ 'a.txt': 'alpha' });
  const post = (body: object, token = admin) => s.call('POST', '/api/admin/sources', { token, body: { name: '來源', path: dir, ...body } });
  assert.equal((await post({}, user)).status, 403);
  assert.match((await post({ path: 'docs/relative' })).json.error.message, /完整路徑/);
  assert.match((await post({ path: join(dir, 'nope') })).json.error.message, /伺服器讀不到/);
  assert.match((await post({ extensions: 'p*f' })).json.error.message, /不是合格的副檔名/);
  assert.match((await post({ intervalMinutes: 2 })).json.error.message, /間隔要是 5 到/);
  const { id } = (await post({})).json.source;
  assert.match((await post({})).json.error.message, /已經有一個叫「來源」/);

  const [one, two] = await Promise.all([s.call('POST', `/api/admin/sources/${id}/scan`, { token: admin }), s.call('POST', `/api/admin/sources/${id}/scan`, { token: admin })]);
  assert.deepEqual([one.status, two.status].sort(), [201, 409]);
  await s.sources.whenIdle();

  assert.equal((await s.call('DELETE', `/api/admin/sources/${id}`, { token: admin })).status, 200);
  assert.equal(existsSync(join(s.dataDir, 'source-docs', `${id}.json`)), false);
  assert.equal((await s.call('GET', `/api/admin/sources/${id}/docs`, { token: admin })).status, 404);
});
