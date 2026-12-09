import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Models } from '../src/models.ts';
import { JsonStore } from '../src/store.ts';
import { makeServer } from './helpers.ts';

const KEY = 'sk-test-0001';

test('模型端點：金鑰不回傳給前端；修改時留空代表沿用', async () => {
  const s = await makeServer();
  const token = await s.signUp('admin', '韌體開發部');
  const body = { name: '主要模型', baseUrl: 'http://10.0.0.5:8000/v1/', model: 'qwen', apiKey: KEY };
  const created = await s.call('POST', '/api/admin/models', { token, body });
  assert.equal(created.status, 201);
  assert.deepEqual({ ...created.json.model, id: '', createdAt: '' }, { id: '', name: '主要模型', baseUrl: 'http://10.0.0.5:8000/v1', model: 'qwen', apiKeyHeader: 'Authorization', concurrency: 2, createdAt: '', hasKey: true });
  assert.equal((await s.call('GET', '/api/admin/models', { token })).text.includes(KEY), false);

  const { id } = created.json.model;
  const updated = await s.call('PUT', `/api/admin/models/${id}`, { token, body: { ...body, apiKey: '', concurrency: 8 } });
  assert.equal(updated.json.model.concurrency, 8);
  assert.equal(readFileSync(join(s.dataDir, 'models.json'), 'utf8').includes(KEY), true, '金鑰沿用');

  assert.match((await s.call('POST', '/api/admin/models', { token, body: { ...body, name: '另一個', baseUrl: 'ftp://x' } })).json.error.message, /http 或 https/);
  assert.match((await s.call('POST', '/api/admin/models', { token, body: { ...body, name: '另一個', concurrency: 0 } })).json.error.message, /同時請求數/);
  assert.equal((await s.call('DELETE', `/api/admin/models/${id}`, { token })).status, 200);
  assert.equal((await s.call('DELETE', `/api/admin/models/${id}`, { token })).status, 404);
});

test('模型端點：測試連線會帶上金鑰，並把失敗原因說清楚', async () => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  let reply = () => new Response(JSON.stringify({ choices: [{ message: { content: 'p' } }] }), { status: 200 });
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, headers: init.headers as Record<string, string> });
    return reply();
  }) as unknown as typeof fetch;
  const models = new Models(new JsonStore(mkdtempSync(join(tmpdir(), 'wiki-server-'))), fakeFetch);
  const bearer = await models.save({ name: 'a', baseUrl: 'http://llm/v1', model: 'm', apiKey: KEY });
  const custom = await models.save({ name: 'b', baseUrl: 'http://llm/v1', model: 'm', apiKey: KEY, apiKeyHeader: 'api-key' });

  assert.equal((await models.test(bearer.id)).ok, true);
  assert.equal(seen[0].url, 'http://llm/v1/chat/completions');
  assert.equal(seen[0].headers.Authorization, `Bearer ${KEY}`);
  await models.test(custom.id);
  assert.equal(seen[1].headers['api-key'], KEY);

  reply = () => new Response('bad key', { status: 401 });
  assert.match((await models.test(bearer.id)).message, /金鑰沒有被接受（HTTP 401）：bad key/);
  reply = () => new Response('<html>', { status: 200 });
  assert.match((await models.test(bearer.id)).message, /不是 OpenAI 相容的格式/);
  reply = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  assert.deepEqual({ ...(await models.test(bearer.id)), ms: 0 }, { ok: false, message: '連不上端點：ECONNREFUSED', ms: 0 });
});
