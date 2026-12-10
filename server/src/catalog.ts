// 知識庫目錄：讀取資料夾 kbs/ 底下的 llm-wiki 知識庫，並依每個知識庫的可見範圍決定誰看得到。
//
// 描述知識庫本身的資訊（名稱、部門、分類…）都來自知識庫自己的 kb.json。
// 這裡只另外存「誰看得到」（kb-access.json），因為那跟人有關、會隨時變。
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PublicUser } from './accounts.ts';
import { llmWikiEntry } from './config.ts';
import type { WikiIngest } from './ingest.ts';
import type { JsonStore } from './store.ts';

const KBS_DIR = 'kbs';
const ACCESS_FILE = 'kb-access.json';
const HISTORY_LIMIT = 30;
const NO_DEPARTMENT = '';

// 圖示的顏色與圖形是知識庫自己的外觀，不屬於頁面的品牌色票。目前依代號固定推算，同一個知識庫每次都一樣。
const ICON_TONES = ['#3478F6', '#5E5CE6', '#30B0C7', '#FF9F0A', '#34C759', '#8E8E93', '#00A676', '#FF453A', '#BF5AF2', '#FF2D55', '#AC8E68', '#64D2FF', '#0A84FF', '#32ADE6'];
const ICON_GLYPHS = ['chip', 'layers', 'link', 'bolt', 'code', 'doc', 'grid', 'pulse', 'box', 'check', 'bug', 'wave', 'flag', 'shield', 'server'];

type LlmWiki = WikiIngest & {
  validateKbJson: (text: string) => { meta: Record<string, unknown> | null; issues: { level: string; message: string }[] };
  readSearchIndex: (root: string) => { pages?: unknown[] } | null;
  readProvenance: (root: string) => { sources: Record<string, unknown> };
  readTextFile: (abs: string) => { text: string };
  initKb: (dir: string, fields: Record<string, string>) => { code: number; text: string };
};
export type NewKb = { name: string; title: string; description: string; owner: string; department: string; category: string; confidentiality: string };

export type AccessScope = 'all' | 'departments' | 'users';
export type KbAccess = { scope: AccessScope; departments: string[]; users: string[] };
type AccessFile = { access: Record<string, KbAccess> };
const OPEN_ACCESS: KbAccess = { scope: 'all', departments: [], users: [] };

export type KbSummary = {
  name: string;
  title: string;
  description: string;
  owner: string;
  /** 沒有填部門的知識庫是空字串 */
  department: string;
  category: string;
  confidentiality: string;
  pages: number;
  sources: number;
  /** 最近一次變更的時間（ISO 8601）；讀不到 git 紀錄時是 null */
  updatedAt: string | null;
  tone: string;
  glyph: string;
};
export type KbHistoryEntry = { at: string; text: string };
export type KbProblem = { folder: string; reason: string };

function pick(list: string[], name: string, salt: number): string {
  let h = salt;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return list[h % list.length]!;
}

function gitLog(root: string, limit: number): KbHistoryEntry[] {
  const r = spawnSync('git', ['-c', 'core.quotepath=false', '-C', root, 'log', `-n${limit}`, '--format=%cI%x09%s'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return [];
  return r.stdout.split('\n').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    return { at: line.slice(0, tab), text: line.slice(tab + 1) };
  });
}

export class Catalog {
  private readonly store: JsonStore;
  /** llm-wiki 的核心函式庫；知識庫的讀寫都透過它 */
  readonly wiki: LlmWiki;
  /** 上一次掃描時沒有通過檢查而略過的資料夾 */
  problems: KbProblem[] = [];

  private constructor(store: JsonStore, wiki: LlmWiki) {
    this.store = store;
    this.wiki = wiki;
  }

  static async open(store: JsonStore, llmWikiDir: string): Promise<Catalog> {
    const wiki = (await import(pathToFileURL(llmWikiEntry(llmWikiDir)).href)) as LlmWiki;
    return new Catalog(store, wiki);
  }

  get kbsDir(): string {
    return this.store.dir(KBS_DIR);
  }

  /** 掃描 kbs/ 底下所有知識庫。kb.json 不合格的資料夾會略過並記在 problems。 */
  private scan(): KbSummary[] {
    const dir = this.kbsDir;
    const problems: KbProblem[] = [];
    const found: KbSummary[] = [];
    for (const folder of readdirSync(dir).sort()) {
      const root = join(dir, folder);
      if (!statSync(root).isDirectory()) continue;
      const kbJson = join(root, 'kb.json');
      if (!existsSync(kbJson)) { problems.push({ folder, reason: '找不到 kb.json' }); continue; }
      const { meta, issues } = this.wiki.validateKbJson(this.wiki.readTextFile(kbJson).text);
      const errors = issues.filter((i) => i.level === 'error');
      if (!meta || errors.length) { problems.push({ folder, reason: errors.map((i) => i.message).join('；') || 'kb.json 讀不出來' }); continue; }
      const name = String(meta.name);
      if (found.some((k) => k.name === name)) { problems.push({ folder, reason: `代號「${name}」和另一個知識庫重複` }); continue; }
      found.push({
        name,
        title: String(meta.title),
        description: String(meta.description),
        owner: String(meta.owner),
        department: typeof meta.department === 'string' ? meta.department : NO_DEPARTMENT,
        category: String(meta.category),
        confidentiality: String(meta.confidentiality),
        pages: this.wiki.readSearchIndex(root)?.pages?.length ?? 0,
        sources: Object.keys(this.wiki.readProvenance(root).sources).length,
        updatedAt: gitLog(root, 1)[0]?.at ?? null,
        tone: pick(ICON_TONES, name, 7),
        glyph: pick(ICON_GLYPHS, name, 13),
      });
      this.roots.set(name, root);
    }
    this.problems = problems;
    return found;
  }

  private readonly roots = new Map<string, string>();

  accessOf(name: string): KbAccess {
    return this.store.read<AccessFile>(ACCESS_FILE, { access: {} }).access[name] ?? OPEN_ACCESS;
  }

  private canSee(user: PublicUser, kb: KbSummary): boolean {
    if (user.role === 'admin') return true;
    const access = this.accessOf(kb.name);
    if (access.scope === 'all') return true;
    if (access.scope === 'departments') return access.departments.includes(user.department);
    return access.users.includes(user.account);
  }

  /** 所有知識庫，不看權限。只給後端自己的流程（pipeline）用。 */
  all(): KbSummary[] {
    return this.scan();
  }

  /** 知識庫在磁碟上的位置。 */
  rootOf(name: string): string {
    this.scan();
    const root = this.roots.get(name);
    if (!root) throw new CatalogError('missing', `沒有「${name}」這個知識庫。`);
    return root;
  }

  /** 用 llm-wiki 的 kb init 建立一個新的知識庫；欄位不合格時把 kb init 的說明原樣丟出。 */
  create(fields: NewKb): KbSummary {
    if (this.scan().some((k) => k.name === fields.name)) throw new CatalogError('field', `已經有代號是「${fields.name}」的知識庫。`);
    const { department, ...required } = fields;
    const result = this.wiki.initKb(join(this.kbsDir, fields.name), department ? { ...required, department } : required);
    // kb init 的訊息是寫給操作指令的人看的，第二行起是「下一步要下什麼指令」，這裡只留第一行的原因
    if (result.code !== 0) throw new CatalogError('field', result.text.split('\n')[0]!.replace(/^\[錯誤\]\s*/, ''));
    return this.scan().find((k) => k.name === fields.name)!;
  }

  /** 這個使用者看得到的知識庫。 */
  listFor(user: PublicUser): KbSummary[] {
    return this.scan().filter((kb) => this.canSee(user, kb));
  }

  /** 單一知識庫與它的變更紀錄；不存在或這個人看不到時回傳 null（兩種情況不區分，避免洩漏有哪些知識庫）。 */
  detailFor(user: PublicUser, name: string): (KbSummary & { history: KbHistoryEntry[] }) | null {
    const kb = this.listFor(user).find((k) => k.name === name);
    if (!kb) return null;
    return { ...kb, history: gitLog(this.roots.get(name)!, HISTORY_LIMIT) };
  }

  /** 管理員設定誰看得到某個知識庫。 */
  async setAccess(name: string, input: { scope?: unknown; departments?: unknown; users?: unknown }): Promise<KbAccess> {
    if (!this.scan().some((k) => k.name === name)) throw new CatalogError('missing', `沒有「${name}」這個知識庫。`);
    const scope = input.scope;
    if (scope !== 'all' && scope !== 'departments' && scope !== 'users') throw new CatalogError('field', 'scope 只能是 all、departments、users 其中之一。');
    const strings = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()))] : []);
    const access: KbAccess = { scope, departments: scope === 'departments' ? strings(input.departments) : [], users: scope === 'users' ? strings(input.users) : [] };
    if (scope === 'departments' && access.departments.length === 0) throw new CatalogError('field', '選「指定部門」時至少要有一個部門。');
    if (scope === 'users' && access.users.length === 0) throw new CatalogError('field', '選「指定名單」時至少要有一個帳號。');
    await this.store.update<AccessFile, void>(ACCESS_FILE, { access: {} }, (current) => ({ value: { access: { ...current.access, [name]: access } }, result: undefined }));
    return access;
  }
}

export class CatalogError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
