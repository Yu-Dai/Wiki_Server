// 進入點：node src/main.ts
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Accounts } from './accounts.ts';
import { createApp } from './app.ts';
import { Catalog } from './catalog.ts';
import { loadConfig } from './config.ts';
import { Library } from './library.ts';
import { Models } from './models.ts';
import { Sources } from './sources.ts';
import { JsonStore } from './store.ts';

const config = loadConfig();
const store = new JsonStore(config.dataDir);
const accounts = new Accounts(store);
const catalog = await Catalog.open(store, config.llmWikiDir);
const sources = new Sources(store);
const app = createApp({ accounts, catalog, library: new Library(store), models: new Models(store), sources, webDir: config.webDir });
await sources.start();

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () => {
  const { port } = server.address() as AddressInfo;
  console.log(`Wiki Server 已啟動：http://${config.host}:${port}`);
  console.log(`資料夾：${config.dataDir}`);
  console.log(`知識庫放在：${catalog.kbsDir}`);
  if (accounts.isEmpty()) console.log('還沒有任何帳號。第一個註冊的人會成為管理員。');
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { sources.stop(); server.close(() => process.exit(0)); });
