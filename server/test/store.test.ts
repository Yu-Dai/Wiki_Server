import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JsonStore, StoreError } from '../src/store.ts';

const newStore = () => new JsonStore(mkdtempSync(join(tmpdir(), 'wiki-store-')));

test('read：檔案不存在回傳預設值；寫入後讀得回來；手動改檔案馬上生效', () => {
  const store = newStore();
  assert.deepEqual(store.read('a.json', { n: 0 }), { n: 0 });
  store.write('sub/a.json', { n: 1 });
  assert.deepEqual(store.read('sub/a.json', null), { n: 1 });
  writeFileSync(store.path('sub/a.json'), '﻿{"n": 2}');
  assert.deepEqual(store.read('sub/a.json', null), { n: 2 }, '記事本存檔會加 BOM，要讀得進來');
  assert.deepEqual(readdirSync(store.path('sub')), ['a.json'], '不留下暫存檔');
});

test('read：內容壞掉時說明是哪個檔案', () => {
  const store = newStore();
  writeFileSync(store.path('bad.json'), '{ "n": ');
  assert.throws(() => store.read('bad.json', null), (e: Error) => e instanceof StoreError && e.message.includes('bad.json') && e.message.includes('不是合法的 JSON'));
});

test('update：同時進來的修改依序執行，不會互相蓋掉', async () => {
  const store = newStore();
  const add = () => store.update<{ n: number }, number>('count.json', { n: 0 }, async (current) => {
    await new Promise((r) => setTimeout(r, Math.random() * 5));
    return { value: { n: current.n + 1 }, result: current.n + 1 };
  });
  const results = await Promise.all(Array.from({ length: 25 }, add));
  assert.deepEqual(results, Array.from({ length: 25 }, (_, i) => i + 1));
  assert.deepEqual(store.read('count.json', null), { n: 25 });
});

test('update：修改中途失敗時檔案不變，後面排隊的照常執行', async () => {
  const store = newStore();
  store.write('v.json', { n: 1 });
  await assert.rejects(store.update('v.json', { n: 0 }, () => { throw new Error('不行'); }), /不行/);
  assert.deepEqual(store.read('v.json', null), { n: 1 });
  await store.update<{ n: number }, void>('v.json', { n: 0 }, (c) => ({ value: { n: c.n + 1 }, result: undefined }));
  assert.deepEqual(store.read('v.json', null), { n: 2 });
});

test('path：不允許跑到資料夾外面；list 與 remove', () => {
  const store = newStore();
  assert.throws(() => store.path('../outside.json'), StoreError);
  store.write('library/b.json', {});
  store.write('library/a.json', {});
  assert.deepEqual(store.list('library'), ['a', 'b']);
  assert.deepEqual(store.list('none'), []);
  store.remove('library/a.json');
  assert.equal(existsSync(store.path('library/a.json')), false);
});
