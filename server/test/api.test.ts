import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PASSWORD, makeServer } from './helpers.ts';

test('帳號：第一個註冊的人是管理員；之後的人要核准才能登入', async () => {
  const s = await makeServer();
  assert.deepEqual((await s.call('GET', '/api/status')).json, { needsFirstAdmin: true, departments: [] });

  const first = await s.call('POST', '/api/register', { body: { account: 'Admin.One', name: '管理員', department: '韌體開發部', password: PASSWORD } });
  assert.equal(first.status, 201);
  assert.deepEqual({ ...first.json.user, createdAt: '' }, { account: 'admin.one', name: '管理員', department: '韌體開發部', role: 'admin', status: 'active', createdAt: '' });
  assert.equal('password' in first.json.user, false);
  assert.deepEqual((await s.call('GET', '/api/status')).json, { needsFirstAdmin: false, departments: ['韌體開發部'] });

  const second = await s.call('POST', '/api/register', { body: { account: 'user1', name: '使用者', department: '韌體開發部', password: PASSWORD } });
  assert.equal(second.json.user.status, 'pending');
  assert.equal(second.json.user.role, 'user');
  const early = await s.call('POST', '/api/login', { body: { account: 'user1', password: PASSWORD } });
  assert.equal(early.status, 403);
  assert.match(early.json.error.message, /等管理員審核/);

  const admin = await s.call('POST', '/api/login', { body: { account: 'admin.one', password: PASSWORD } });
  assert.equal(admin.status, 200);
  assert.match(admin.headers.get('set-cookie') ?? '', /^wiki_login=.+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=2592000$/);
  const token = admin.json.token;
  assert.equal((await s.call('GET', '/api/admin/users', { token })).json.users.length, 2);
  assert.equal((await s.call('POST', '/api/admin/users/user1/approve', { token })).json.user.status, 'active');
  assert.equal((await s.call('POST', '/api/admin/users/user1/approve', { token })).status, 409, '已經核准過就不能再核准');
  assert.equal((await s.call('POST', '/api/login', { body: { account: 'user1', password: PASSWORD } })).status, 200);
});

test('帳號：欄位不合格、帳號重複、部門不在清單裡都擋下', async () => {
  const s = await makeServer();
  await s.signUp('admin', '韌體開發部');
  const reg = (body: object) => s.call('POST', '/api/register', { body: { account: 'u2', name: '名字', department: '韌體開發部', password: PASSWORD, ...body } });
  assert.match((await reg({ account: 'A B' })).json.error.message, /帳號要 2 到 32 個字/);
  assert.match((await reg({ password: 'short' })).json.error.message, /密碼要 8 到 200 個字/);
  assert.match((await reg({ name: '  ' })).json.error.message, /姓名必填/);
  assert.match((await reg({ department: '不存在的部門' })).json.error.message, /部門要從清單裡選：韌體開發部/);
  const taken = await reg({ account: 'ADMIN' });
  assert.equal(taken.status, 409);
  assert.equal(s.accounts.list().length, 1, '失敗的註冊不會留下資料');
});

test('登入：密碼錯與帳號不存在回同樣的訊息；登出後憑證失效；密碼不以明文存檔', async () => {
  const s = await makeServer();
  const token = await s.signUp('admin', '韌體開發部');
  const wrongPassword = await s.call('POST', '/api/login', { body: { account: 'admin', password: 'wrong-password' } });
  const noSuchUser = await s.call('POST', '/api/login', { body: { account: 'nobody', password: PASSWORD } });
  assert.equal(wrongPassword.status, 401);
  assert.deepEqual(wrongPassword.json, noSuchUser.json);

  assert.equal((await s.call('GET', '/api/me', { token })).json.user.account, 'admin');
  assert.equal((await s.call('GET', '/api/me')).status, 401);
  assert.equal((await s.call('GET', '/api/me', { token: 'made-up' })).status, 401);

  const files = readFileSync(join(s.dataDir, 'users.json'), 'utf8') + readFileSync(join(s.dataDir, 'logins.json'), 'utf8');
  assert.equal(files.includes(PASSWORD), false);
  assert.equal(files.includes(token), false, '登入憑證只存雜湊');

  assert.equal((await s.call('POST', '/api/logout', { token })).status, 200);
  assert.equal((await s.call('GET', '/api/me', { token })).status, 401);
});

test('手動加帳號：users.json 裡 password 為 null 的啟用帳號，第一次登入時設定密碼', async () => {
  const s = await makeServer();
  await s.signUp('admin', '韌體開發部');
  const file = join(s.dataDir, 'users.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.users.push({ account: 'manual', name: '手動加的', department: '韌體開發部', role: 'user', status: 'active', password: null, createdAt: '2026-12-09T00:00:00.000Z' });
  writeFileSync(file, JSON.stringify(data, null, 2));

  assert.match((await s.call('POST', '/api/login', { body: { account: 'manual', password: 'short' } })).json.error.message, /密碼要 8 到 200 個字/);
  assert.equal((await s.call('POST', '/api/login', { body: { account: 'manual', password: 'first-password-1' } })).status, 200);
  assert.equal((await s.call('POST', '/api/login', { body: { account: 'manual', password: 'another-password' } })).status, 401, '設定之後就要用那組密碼');
  assert.equal((await s.call('POST', '/api/login', { body: { account: 'manual', password: 'first-password-1' } })).status, 200);
});

test('權限：一般使用者不能用管理功能；修改類的請求只收 JSON', async () => {
  const s = await makeServer();
  const admin = await s.signUp('admin', '韌體開發部');
  const user = await s.signUp('user1', '韌體開發部', admin);
  assert.equal((await s.call('GET', '/api/admin/users', { token: user })).status, 403);
  assert.equal((await s.call('POST', '/api/admin/users/admin/reject', { token: user })).status, 403);
  assert.equal((await s.call('GET', '/api/admin/users')).status, 401);
  const form = await s.app.request('/api/login', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'account=admin&password=x' });
  assert.equal(form.status, 400);
  assert.equal((await s.call('GET', '/api/nothing', { token: admin })).status, 404);
});

test('知識庫目錄：從 kb.json 讀出部門與分類；不合格的資料夾略過並列給管理員', async () => {
  const s = await makeServer();
  const admin = await s.signUp('admin', '韌體開發部');
  s.addKb('uart-driver', { department: '韌體開發部', category: 'driver' });
  s.addKb('my-notes');
  writeFileSync(join(s.catalog.kbsDir, 'stray.txt'), 'x');
  s.store.write('kbs/broken/kb.json', { name: 'Broken Name' });

  const { kbs } = (await s.call('GET', '/api/kbs', { token: admin })).json;
  assert.deepEqual(kbs.map((k: any) => [k.name, k.department, k.category, k.pages, k.sources]), [['my-notes', '', 'test', 0, 0], ['uart-driver', '韌體開發部', 'driver', 0, 0]]);
  assert.match(kbs[0].tone, /^#[0-9A-F]{6}$/);
  assert.ok(Date.parse(kbs[0].updatedAt) > 0);
  assert.deepEqual((await s.call('GET', '/api/kbs', { token: admin })).json.kbs, kbs, '圖示的顏色與圖形每次都一樣');

  const adminView = (await s.call('GET', '/api/admin/kbs', { token: admin })).json;
  assert.deepEqual(adminView.problems.map((p: any) => p.folder), ['broken']);
  assert.deepEqual(adminView.kbs[0].access, { scope: 'all', departments: [], users: [] });

  const detail = (await s.call('GET', '/api/kbs/uart-driver', { token: admin })).json.kb;
  assert.deepEqual(detail.history.map((h: any) => h.text), ['init: uart-driver']);
  assert.equal((await s.call('GET', '/api/kbs/nope', { token: admin })).status, 404);
});

test('可見範圍：預設全部看得到；可以限定部門或名單；看不到的人查不到也加不進去', async () => {
  const s = await makeServer();
  const admin = await s.signUp('admin', '韌體開發部');
  await s.call('PUT', '/api/admin/departments', { token: admin, body: { departments: ['韌體開發部', '硬體設計部'] } });
  const fw = await s.signUp('fw1', '韌體開發部', admin);
  const hw = await s.signUp('hw1', '硬體設計部', admin);
  s.addKb('open-kb');
  s.addKb('fw-only');
  s.addKb('named');
  const names = async (token: string) => (await s.call('GET', '/api/kbs', { token })).json.kbs.map((k: any) => k.name);
  assert.deepEqual(await names(hw), ['fw-only', 'named', 'open-kb']);

  const setAccess = (name: string, body: object) => s.call('PUT', `/api/admin/kbs/${name}/access`, { token: admin, body });
  assert.equal((await setAccess('fw-only', { scope: 'departments', departments: ['韌體開發部'] })).status, 200);
  assert.equal((await setAccess('named', { scope: 'users', users: ['hw1'] })).status, 200);
  assert.match((await setAccess('named', { scope: 'departments', departments: [] })).json.error.message, /至少要有一個部門/);
  assert.equal((await setAccess('nope', { scope: 'all' })).status, 404);
  assert.equal((await s.call('PUT', '/api/admin/kbs/open-kb/access', { token: fw, body: { scope: 'all' } })).status, 403);

  assert.deepEqual(await names(fw), ['fw-only', 'open-kb']);
  assert.deepEqual(await names(hw), ['named', 'open-kb']);
  assert.deepEqual(await names(admin), ['fw-only', 'named', 'open-kb'], '管理員全部看得到');
  assert.equal((await s.call('GET', '/api/kbs/fw-only', { token: hw })).status, 404);
  const add = await s.call('PUT', '/api/library', { token: hw, body: { items: [{ type: 'kb', id: 'fw-only', on: true }] } });
  assert.equal(add.status, 400);
  assert.match(add.json.error.message, /沒有權限使用/);
});

test('我的知識庫：存取群組與開關；每個人各自一份；知識庫被收回權限後自動消失', async () => {
  const s = await makeServer();
  const admin = await s.signUp('admin', '韌體開發部');
  const user = await s.signUp('user1', '韌體開發部', admin);
  for (const name of ['kb-a', 'kb-b', 'kb-c']) s.addKb(name);
  const items = [{ type: 'kb', id: 'kb-a', on: true }, { type: 'group', name: ' 日常 ', items: [{ id: 'kb-b', on: true }, { id: 'kb-c', on: false }] }];

  assert.deepEqual((await s.call('GET', '/api/library', { token: user })).json, { items: [] });
  const saved = await s.call('PUT', '/api/library', { token: user, body: { items } });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.items[1].name, '日常');
  assert.deepEqual((await s.call('GET', '/api/library', { token: user })).json.items, saved.json.items);
  assert.deepEqual((await s.call('GET', '/api/library', { token: admin })).json, { items: [] });

  const bad = async (body: object) => (await s.call('PUT', '/api/library', { token: user, body })).json.error?.message ?? '';
  assert.match(await bad({ items: [{ type: 'kb', id: 'kb-a', on: true }, { type: 'kb', id: 'kb-a', on: false }] }), /重複出現/);
  assert.match(await bad({ items: [{ type: 'group', name: '', items: [{ id: 'kb-a', on: true }] }] }), /群組名稱必填/);
  assert.match(await bad({ items: [{ type: 'group', name: '空的', items: [] }] }), /至少要有一個知識庫/);
  assert.match(await bad({ items: [{ type: 'kb', id: 'kb-a' }] }), /要有 id（文字）與 on/);
  assert.match(await bad({ items: 'x' }), /必須是陣列/);
  assert.deepEqual((await s.call('GET', '/api/library', { token: user })).json.items, saved.json.items, '不合格的內容不會蓋掉原本的清單');

  await s.call('PUT', '/api/admin/kbs/kb-b/access', { token: admin, body: { scope: 'users', users: ['admin'] } });
  await s.call('PUT', '/api/admin/kbs/kb-a/access', { token: admin, body: { scope: 'users', users: ['admin'] } });
  assert.deepEqual((await s.call('GET', '/api/library', { token: user })).json.items, [{ type: 'group', name: '日常', items: [{ id: 'kb-c', on: false }] }]);
});

test('靜態檔：提供前端頁面，不能讀到資料夾外面', async () => {
  const s = await makeServer();
  const home = await s.call('GET', '/');
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type') ?? '', /text\/html/);
  assert.match(home.text, /<title>/);
  assert.equal((await s.call('GET', '/assets/sam-brand.css')).status, 200);
  assert.equal((await s.call('GET', '/missing.js')).status, 404);
  assert.equal((await s.call('GET', '/..%2F..%2Fserver%2Fpackage.json')).status, 404);
  assert.equal((await s.call('GET', '/%2e%2e/server/package.json')).status, 404);
});
