import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Accounts } from '../src/accounts.ts';
import { Answerer } from '../src/answer.ts';
import { createApp } from '../src/app.ts';
import { Catalog } from '../src/catalog.ts';
import { Chats } from '../src/chats.ts';
import { llmWikiEntry, loadConfig } from '../src/config.ts';
import { Library } from '../src/library.ts';
import { Converter } from '../src/convert.ts';
import { Ingester } from '../src/ingest.ts';
import { Llm } from '../src/llm.ts';
import { Models } from '../src/models.ts';
import { Pipeline } from '../src/pipeline.ts';
import { Sources } from '../src/sources.ts';
import { JsonStore } from '../src/store.ts';

// 測試用的 git 身分，不依賴這台機器的設定
Object.assign(process.env, { GIT_AUTHOR_NAME: 'tester', GIT_AUTHOR_EMAIL: 'tester@example.com', GIT_COMMITTER_NAME: 'tester', GIT_COMMITTER_EMAIL: 'tester@example.com' });

export const LLM_WIKI_DIR = loadConfig().llmWikiDir;
export const WEB_DIR = resolve(import.meta.dirname, '..', '..', 'web');
export const PASSWORD = 'correct-horse-9';

type InitKb = (dir: string, fields: Record<string, string>) => { code: number; text: string };

/** 假的模型端點：reply 收到提示文字，回傳模型要回答的文字；丟出錯誤代表端點連不上。 */
export type FakeModel = {
  /** 分類等一般提問的回答 */
  reply: (prompt: string) => string;
  /** 當作者時的回答；預設為每份來源寫一頁合格的頁面 */
  author: (prompt: string) => string;
  /** 當檢查者時的回答；預設是沒有問題 */
  checker: (prompt: string) => string;
  /** 回答問題時的回答；預設是查不到 */
  answerer: (prompt: string) => string;
  prompts: string[];
};

/** 一頁通過 llm-wiki 檢查的頁面。 */
export const pageBlock = (id: string, source: string, body = '內容。') => [
  `=== FILE: wiki/${id}.md ===`, '---', `title: ${id}`, 'type: summary', 'summary: 測試用的頁面', 'keywords: [測試]', 'aliases: []', 'sources:', `  - ${source}:L1-L1`, '---', '', '## 內容', '', body, '', '## 相關頁面', '', '（沒有）', '', '## 來源', '', `- ${source}:L1-L1`, '=== END ===',
].join('\n');

export async function makeServer() {
  const dataDir = mkdtempSync(join(tmpdir(), 'wiki-server-'));
  const store = new JsonStore(dataDir);
  const accounts = new Accounts(store);
  const catalog = await Catalog.open(store, LLM_WIKI_DIR);
  const sources = new Sources(store);
  let pageNo = 0;
  const model: FakeModel = {
    reply: () => '{}',
    author: (prompt) => { pageNo += 1; return `${pageBlock(`notes/page-${pageNo}`, /來源：(raw\/\S+?)（/.exec(prompt)![1]!)}\n=== SUMMARY: 新增了測試頁 ${pageNo} ===`; },
    checker: () => '=== OK ===',
    answerer: () => '=== ANSWER ===\n知識庫裡查不到。',
    prompts: [],
  };
  const fakeFetch = (async (_url: string, init: RequestInit) => {
    const messages = (JSON.parse(init.body as string) as { messages: { role: string; content: string }[] }).messages;
    const prompt = messages.at(-1)!.content;
    model.prompts.push(prompt);
    return new Response(JSON.stringify({ choices: [{ message: { content: (messages[0]!.content.startsWith('你是作者') ? model.author : messages[0]!.content.startsWith('你是檢查者') ? model.checker : messages[0]!.content.startsWith('你是知識庫助理') ? model.answerer : model.reply)(prompt) } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const models = new Models(store, fakeFetch);
  const config = loadConfig();
  const llm = new Llm(models, fakeFetch, async () => undefined);
  const pipeline = new Pipeline({ store, sources, catalog, converter: new Converter(store, config), llm, ingester: new Ingester(catalog.wiki, llm), departments: () => accounts.departments() });
  const chats = new Chats(store, await Answerer.open(LLM_WIKI_DIR, llm, (kb, raw) => pipeline.originalOf(kb, raw)?.name ?? null));
  const app = createApp({ accounts, catalog, library: new Library(store), chats, models, sources, pipeline, webDir: WEB_DIR });
  const { initKb } = (await import(pathToFileURL(llmWikiEntry(LLM_WIKI_DIR)).href)) as { initKb: InitKb };

  /** 用 llm-wiki 的 kb init 在 kbs/ 底下建一個真的知識庫。 */
  const addKb = (name: string, extra: Record<string, string> = {}) => {
    const r = initKb(join(catalog.kbsDir, name), { name, title: `${name} 標題`, description: `${name} 的描述`, owner: 'tester', category: 'test', confidentiality: 'internal', ...extra });
    if (r.code !== 0) throw new Error(r.text);
  };

  /** 送出請求。token 有給就帶登入憑證；body 有給就以 JSON 送出。 */
  const call = async (method: string, path: string, options: { token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.authorization = `Bearer ${options.token}`;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    const response = await app.request(path, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    const text = await response.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* 靜態檔不是 JSON */ }
    return { status: response.status, json, text, headers: response.headers };
  };

  /** 註冊並登入，回傳憑證。第一個人是管理員；其他人由管理員核准後才登入。 */
  const signUp = async (account: string, department: string, adminToken?: string) => {
    const registered = await call('POST', '/api/register', { body: { account, name: `${account} 名字`, department, password: PASSWORD } });
    if (registered.status !== 201) throw new Error(registered.text);
    if (adminToken) await call('POST', `/api/admin/users/${account}/approve`, { token: adminToken });
    const login = await call('POST', '/api/login', { body: { account, password: PASSWORD } });
    if (login.status !== 200) throw new Error(login.text);
    return login.json.token as string;
  };

  return { dataDir, store, accounts, catalog, sources, models, model, pipeline, chats, app, addKb, call, signUp };
}
