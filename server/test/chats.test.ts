import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeServer, pageBlock } from './helpers.ts';

/** 一個知識庫，裡面有一份由 pipeline 寫進去的文件與一頁說明；管理員已經把它加入並啟用。 */
async function setUp() {
  const s = await makeServer();
  s.addKb('fw-boot');
  s.model.reply = () => '{"choice":"kb:fw-boot","reason":"r"}';
  s.model.author = (prompt) => `${pageBlock('boot/flow', /來源：(raw\/\S+?)（/.exec(prompt)![1]!, '先初始化時脈，再載入韌體。')}\n=== SUMMARY: 新增開機流程 ===`;
  await s.models.save({ name: '模型', baseUrl: 'http://llm/v1', model: 'm' });
  const dir = mkdtempSync(join(tmpdir(), 'wiki-source-'));
  writeFileSync(join(dir, '開機 流程.md'), '# 開機流程\n先初始化時脈，再載入韌體。\n');
  const source = await s.sources.save({ name: '來源', path: dir });
  await s.sources.scan(source.id);
  await s.sources.whenIdle();
  s.pipeline.kick();
  await s.pipeline.whenIdle();
  const token = await s.signUp('admin', '韌體開發部');
  await s.call('PUT', '/api/library', { token, body: { items: [{ type: 'kb', id: 'fw-boot', on: true }] } });
  const ask = async (question: string, chat?: string, as = token) => {
    const r = await s.call('POST', '/api/chats/ask', { token: as, body: { question, chat } });
    await s.chats.whenIdle();
    return r;
  };
  return { s, token, ask };
}

test('問答：模型搜尋、讀頁面後回答，回答帶頁面引用與可下載的原始檔', async () => {
  const { s, token, ask } = await setUp();
  const saw: string[] = [];
  s.model.answerer = (prompt) => {
    saw.push(prompt);
    if (saw.length === 1) return '先查一下。\n=== SEARCH: 開機, boot ===';
    if (saw.length === 2) return '=== READ: fw-boot:boot/flow ===';
    return '=== ANSWER ===\n開機時先初始化時脈，再載入韌體。[[fw-boot:boot/flow]] 另外參考 [[fw-boot:boot/none]]。';
  };
  const asked = await ask('開機流程是什麼？');
  assert.equal(asked.status, 201);
  assert.equal(asked.json.chat.messages[1].status, 'working', '提問後立刻回應，回答在背景進行');
  assert.match(saw[0]!, /代號 fw-boot｜fw-boot 標題[\s\S]*問題：開機流程是什麼？/, '第一則訊息列出啟用的知識庫');
  assert.match(saw[1]!, /知識庫 fw-boot｜頁面 boot\/flow/, '搜尋結果交回給模型');
  assert.match(saw[2]!, /先初始化時脈，再載入韌體。/, '頁面全文交回給模型');

  const chat = (await s.call('GET', `/api/chats/${asked.json.chat.id}`, { token })).json.chat;
  const reply = chat.messages[1];
  assert.equal(chat.title, '開機流程是什麼？');
  assert.equal(reply.status, 'done');
  assert.equal(reply.text, '開機時先初始化時脈，再載入韌體。[[fw-boot:boot/flow]] 另外參考 。', '不存在的頁面引用被拿掉');
  assert.deepEqual(reply.steps, ['搜尋頁面：開機、boot', '讀頁面：fw-boot:boot/flow']);
  assert.deepEqual(reply.refs, [{ kb: 'fw-boot', page: 'boot/flow', title: 'boot/flow' }]);
  assert.equal(reply.files.length, 1);
  assert.equal(reply.files[0].name, '開機 流程.md');

  const file = await s.call('GET', `/api/files/fw-boot/${reply.files[0].raw.split('/').map(encodeURIComponent).join('/')}`, { token });
  assert.equal(file.status, 200);
  assert.equal(file.text, '# 開機流程\n先初始化時脈，再載入韌體。\n');
  assert.equal(file.headers.get('content-disposition'), `attachment; filename*=UTF-8''${encodeURIComponent('開機 流程.md')}`);
  assert.equal((await s.call('GET', '/api/files/fw-boot/raw/nothing.md', { token })).status, 404);
});

test('問答：接著問會帶上先前的問答；對話可以列出、刪除，別人看不到', async () => {
  const { s, token, ask } = await setUp();
  s.model.answerer = () => '=== ANSWER ===\n第一個回答。';
  const first = await ask('第一個問題');
  const id = first.json.chat.id;
  let history = '';
  const fakeFetchSaw = s.model.prompts.length;
  s.model.answerer = (prompt) => { history = prompt; return '沒有照格式的回答'; };
  await ask('第二個問題', id);
  const chat = (await s.call('GET', `/api/chats/${id}`, { token })).json.chat;
  assert.deepEqual(chat.messages.map((m: { text: string }) => m.text), ['第一個問題', '第一個回答。', '第二個問題', '沒有照格式的回答'], '提醒一次後還是沒照格式，就把整段當成回答');
  assert.equal(s.model.prompts.length - fakeFetchSaw, 2);
  assert.match(history, /沒有指令，也沒有 === ANSWER ===/);

  await ask('另一段對話');
  const listed = (await s.call('GET', '/api/chats', { token })).json.chats;
  assert.deepEqual(listed.map((c: { title: string }) => c.title), ['另一段對話', '第一個問題'], '最近用過的在前');

  const other = await s.signUp('user1', '韌體開發部', token);
  assert.deepEqual((await s.call('GET', '/api/chats', { token: other })).json.chats, []);
  assert.equal((await s.call('GET', `/api/chats/${id}`, { token: other })).status, 404);
  assert.equal((await s.call('DELETE', `/api/chats/${id}`, { token: other })).status, 404);
  assert.equal((await s.call('DELETE', `/api/chats/${id}`, { token })).status, 200);
  assert.equal((await s.call('GET', `/api/chats/${id}`, { token })).status, 404);
  assert.equal((await s.call('GET', '/api/chats/..%2F..%2Faccounts', { token })).status, 404);
});

test('問答：沒有啟用知識庫、問題是空的都會被擋；看不到的知識庫不會被查也不能下載；模型連不上時說明原因', async () => {
  const { s, token, ask } = await setUp();
  assert.equal((await ask('  ')).status, 400);
  const other = await s.signUp('user1', '韌體開發部', token);
  const none = await ask('問題', undefined, other);
  assert.equal(none.status, 400);
  assert.match(none.json.error.message, /還沒有啟用任何知識庫/);

  await s.call('PUT', '/api/library', { token: other, body: { items: [{ type: 'kb', id: 'fw-boot', on: true }] } });
  await s.call('PUT', '/api/admin/kbs/fw-boot/access', { token, body: { scope: 'users', users: ['admin'] } });
  assert.equal((await ask('問題', undefined, other)).status, 400, '加入之後被收回權限，就不再查這個知識庫');
  const raw = s.pipeline.items()[0]!.raw!;
  assert.equal((await s.call('GET', `/api/files/fw-boot/${raw.split('/').map(encodeURIComponent).join('/')}`, { token: other })).status, 404);

  s.model.answerer = () => { throw new Error('ECONNREFUSED'); };
  const failed = await ask('問題');
  const reply = (await s.call('GET', `/api/chats/${failed.json.chat.id}`, { token })).json.chat.messages[1];
  assert.equal(reply.status, 'failed');
  assert.match(reply.text, /模型端點現在連不上/);
});
