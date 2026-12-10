// 進入點：node src/main.ts
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Accounts } from './accounts.ts';
import { Answerer } from './answer.ts';
import { createApp } from './app.ts';
import { Catalog } from './catalog.ts';
import { Chats } from './chats.ts';
import { loadConfig } from './config.ts';
import { Library } from './library.ts';
import { Converter } from './convert.ts';
import { Ingester } from './ingest.ts';
import { Llm } from './llm.ts';
import { Models } from './models.ts';
import { Pipeline } from './pipeline.ts';
import { Sources } from './sources.ts';
import { JsonStore } from './store.ts';

const config = loadConfig();
const store = new JsonStore(config.dataDir);
const accounts = new Accounts(store);
const catalog = await Catalog.open(store, config.llmWikiDir);
// 知識庫的 git 紀錄以後端的名義寫入，不依賴這台電腦上有沒有設定 git 身分
process.env.GIT_AUTHOR_NAME ??= 'Wiki Server';
process.env.GIT_AUTHOR_EMAIL ??= 'wiki-server@localhost';
process.env.GIT_COMMITTER_NAME ??= process.env.GIT_AUTHOR_NAME;
process.env.GIT_COMMITTER_EMAIL ??= process.env.GIT_AUTHOR_EMAIL;

const sources = new Sources(store);
const models = new Models(store);
const llm = new Llm(models);
const pipeline = new Pipeline({ store, sources, catalog, converter: new Converter(store, config), llm, ingester: new Ingester(catalog.wiki, llm), departments: () => accounts.departments() });
sources.onScanDone = () => pipeline.kick();
const chats = new Chats(store, await Answerer.open(config.llmWikiDir, llm, (kb, raw) => pipeline.originalOf(kb, raw)?.name ?? null));
const app = createApp({ accounts, catalog, library: new Library(store), chats, models, sources, pipeline, webDir: config.webDir });
await sources.start();
pipeline.kick();

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () => {
  const { port } = server.address() as AddressInfo;
  console.log(`Wiki Server 已啟動：http://${config.host}:${port}`);
  console.log(`資料夾：${config.dataDir}`);
  console.log(`知識庫放在：${catalog.kbsDir}`);
  if (accounts.isEmpty()) console.log('還沒有任何帳號。第一個註冊的人會成為管理員。');
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { sources.stop(); server.close(() => process.exit(0)); });
