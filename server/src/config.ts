// 啟動設定：全部來自環境變數，沒設定時用適合單機試用的預設值。
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const DEFAULT_PORT = 8770;
const DEFAULT_HOST = '127.0.0.1';

export type Config = {
  /** 帳號、設定、我的知識庫等 JSON 檔，以及 kbs/ 底下的知識庫 */
  dataDir: string;
  /** llm-wiki 倉庫（Yu-Dai/my_test）的位置 */
  llmWikiDir: string;
  /** to-markdown 技能（Yu-Dai/MySkill_Repo 的 to-markdown 資料夾）的位置 */
  toMarkdownDir: string;
  /** 執行 to-markdown 用的 Python；to-markdown 自己帶有 runtime 時優先用它 */
  python: string;
  /** 前端靜態檔 */
  webDir: string;
  host: string;
  port: number;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = env.WIKI_PORT ? Number(env.WIKI_PORT) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`WIKI_PORT 必須是 0 到 65535 的整數，目前是「${env.WIKI_PORT}」`);
  }
  return {
    dataDir: resolve(env.WIKI_DATA_DIR ?? join(REPO_ROOT, 'data')),
    llmWikiDir: resolve(env.WIKI_LLM_WIKI ?? join(REPO_ROOT, '..', 'my_test')),
    toMarkdownDir: resolve(env.WIKI_TO_MARKDOWN ?? join(REPO_ROOT, '..', 'MySkill_Repo', 'to-markdown')),
    python: env.WIKI_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3'),
    webDir: resolve(env.WIKI_WEB_DIR ?? join(REPO_ROOT, 'web')),
    host: env.WIKI_HOST ?? DEFAULT_HOST,
    port,
  };
}

/** llm-wiki 核心函式庫的進入點；不存在時說明怎麼設定。 */
export function llmWikiEntry(llmWikiDir: string): string {
  const entry = join(llmWikiDir, 'src', 'core', 'index.js');
  if (!existsSync(entry)) {
    throw new Error(`找不到 llm-wiki：${entry} 不存在。請把環境變數 WIKI_LLM_WIKI 設成 llm-wiki 倉庫的位置，並在那裡執行過 npm install。`);
  }
  return entry;
}
