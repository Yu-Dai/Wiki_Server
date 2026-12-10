// 資料來源：設定、每份文件的狀態、掃描與取回原始檔。
//
// 一次掃描分兩步：先列出來源裡所有文件，和上次記下的比對；再把新增或變動的文件複製到
// originals/（依內容的 SHA-256 命名，所以同樣內容只存一份）。
// 進度每取回一批就寫回磁碟，程式中途被關掉，下次掃描會從沒做完的文件接著做。
// 取回後的文件狀態是 waiting（等待整理）；轉檔、分類、入庫由之後的 pipeline 接手。
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, renameSync, rmSync } from 'node:fs';
import { extname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { FolderConnector, isFolderPath } from './connectors/folder.ts';
import type { Connector, FoundFile } from './connectors/types.ts';
import type { JsonStore } from './store.ts';

const SOURCES_FILE = 'sources.json';
const RUNS_FILE = 'runs.json';
const DOCS_DIR = 'source-docs';
const ORIGINALS_DIR = 'originals';
const ID_BYTES = 6;
const NAME_MAX = 60;
const PATH_MAX = 400;
const EXTENSIONS_MAX = 40;
const EXTENSION_RE = /^[a-z0-9]{1,10}$/;
const INTERVAL_MIN = 5;
const INTERVAL_MAX = 7 * 24 * 60;
const MS_PER_MINUTE = 60_000;
const FETCH_CONCURRENCY = 4;
const SAVE_EVERY_DOCS = 20;
const RUNS_KEPT = 50;
const RUN_ERRORS_KEPT = 20;
const DOCS_PAGE_MAX = 200;
const SCHEDULER_TICK_MS = 30_000;
const HASH_DIR_CHARS = 2;

export class SourceError extends Error {
  readonly code: 'field' | 'missing' | 'busy';
  constructor(code: 'field' | 'missing' | 'busy', message: string) {
    super(message);
    this.code = code;
  }
}

export type Source = {
  id: string;
  name: string;
  type: 'folder';
  path: string;
  /** 只收這些副檔名（小寫、不含點）；空的代表全部都收 */
  extensions: string[];
  /** 每隔幾分鐘自動掃描一次；0 代表只在按下「立即掃描」時掃描 */
  intervalMinutes: number;
  enabled: boolean;
  /** 轉檔方式：fast 只用腳本；precise 另外請看圖模型描述圖片，比較慢 */
  convertMode: 'fast' | 'precise';
  createdAt: string;
  lastScanAt: string | null;
};
export type DocStatus = 'waiting' | 'failed' | 'removed';
export type Doc = {
  key: string;
  size: number;
  mtimeMs: number;
  /** 內容的 SHA-256；還沒成功取回過是空字串 */
  hash: string;
  /** 原始檔在資料夾裡的相對位置 */
  original: string;
  status: DocStatus;
  /** 內容每變動一次加一，pipeline 用它判斷要不要重新整理 */
  revision: number;
  fetchedAt: string | null;
  error?: string;
};
export type RunCounts = { found: number; added: number; changed: number; unchanged: number; removed: number; fetched: number; failed: number };
export type Run = {
  id: string;
  sourceId: string;
  sourceName: string;
  trigger: 'manual' | 'schedule' | 'resume';
  state: 'running' | 'done' | 'failed' | 'interrupted';
  phase: 'listing' | 'fetching' | 'finished';
  startedAt: string;
  finishedAt: string | null;
  /** 這次要取回幾份；列完文件才知道 */
  toFetch: number;
  counts: RunCounts;
  errors: { key: string; message: string }[];
  /** 整次掃描失敗的原因（例如來源連不上） */
  error?: string;
};
export type SourceSummary = Source & { docs: Record<DocStatus, number>; running: boolean };

type SourcesFile = { sources: Source[] };
type RunsFile = { runs: Run[] };
type DocsFile = { docs: Record<string, Doc> };

const NO_SOURCES: SourcesFile = { sources: [] };
const NO_RUNS: RunsFile = { runs: [] };
const docsFile = (id: string) => `${DOCS_DIR}/${id}.json`;
const newId = () => randomBytes(ID_BYTES).toString('hex');

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new SourceError('field', `${label}必填。`);
  if (value.trim().length > max) throw new SourceError('field', `${label}最多 ${max} 個字。`);
  return value.trim();
}

function parseExtensions(value: unknown): string[] {
  const parts = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,，、]+/) : value === undefined || value === null ? [] : null;
  if (!parts) throw new SourceError('field', '副檔名要用逗號分開，例如 pdf, docx。');
  const list = [...new Set(parts.map((p) => String(p).trim().toLowerCase().replace(/^\*?\./, '')).filter(Boolean))];
  const bad = list.find((e) => !EXTENSION_RE.test(e));
  if (bad) throw new SourceError('field', `「${bad}」不是合格的副檔名，只能用英文字母與數字。`);
  if (list.length > EXTENSIONS_MAX) throw new SourceError('field', `副檔名最多 ${EXTENSIONS_MAX} 個。`);
  return list.sort();
}

export class Sources {
  private readonly store: JsonStore;
  private readonly now: () => Date;
  private readonly active = new Map<string, { run: Run; done: Promise<void> }>();
  private timer: NodeJS.Timeout | undefined;
  /** 每次掃描結束後呼叫；pipeline 用它得知有新的文件要整理 */
  onScanDone: (() => void) | undefined;

  constructor(store: JsonStore, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  private connectorOf(source: Pick<Source, 'type' | 'path' | 'extensions'>): Connector {
    return new FolderConnector(source.path, source.extensions);
  }

  private find(id: string): Source {
    const source = this.store.read(SOURCES_FILE, NO_SOURCES).sources.find((s) => s.id === id);
    if (!source) throw new SourceError('missing', '沒有這個資料來源。');
    return source;
  }

  list(): SourceSummary[] {
    return this.store.read(SOURCES_FILE, NO_SOURCES).sources.map((source) => {
      const docs: Record<DocStatus, number> = { waiting: 0, failed: 0, removed: 0 };
      for (const doc of Object.values(this.store.read<DocsFile>(docsFile(source.id), { docs: {} }).docs)) docs[doc.status] += 1;
      return { ...source, convertMode: source.convertMode ?? 'fast', docs, running: this.active.has(source.id) };
    });
  }

  /** 所有來源與各自的文件紀錄。給 pipeline 比對有哪些文件要整理。 */
  everything(): { source: Source; docs: Doc[] }[] {
    return this.store.read(SOURCES_FILE, NO_SOURCES).sources.map((source) => ({
      source: { ...source, convertMode: source.convertMode ?? 'fast' },
      docs: Object.values(this.store.read<DocsFile>(docsFile(source.id), { docs: {} }).docs),
    }));
  }

  /** 新增（不給 id）或修改。儲存前先確認伺服器真的讀得到這個位置。 */
  async save(input: Record<string, unknown>, id?: string): Promise<Source> {
    const name = text(input.name, '名稱', NAME_MAX);
    const path = text(input.path, '位置', PATH_MAX);
    if ((input.type ?? 'folder') !== 'folder') throw new SourceError('field', '目前只支援資料夾這一種來源。');
    if (!isFolderPath(path)) throw new SourceError('field', '位置要寫完整路徑，例如 \\\\fileserver\\share\\docs 或 D:\\docs。');
    const extensions = parseExtensions(input.extensions);
    const intervalMinutes = input.intervalMinutes === undefined || input.intervalMinutes === '' ? 0 : Number(input.intervalMinutes);
    if (!Number.isInteger(intervalMinutes) || (intervalMinutes !== 0 && (intervalMinutes < INTERVAL_MIN || intervalMinutes > INTERVAL_MAX))) {
      throw new SourceError('field', `自動掃描的間隔要是 ${INTERVAL_MIN} 到 ${INTERVAL_MAX} 分鐘的整數，或填 0 代表只手動掃描。`);
    }
    const enabled = input.enabled === undefined ? true : input.enabled === true;
    const convertMode = input.convertMode ?? 'fast';
    if (convertMode !== 'fast' && convertMode !== 'precise') throw new SourceError('field', '轉檔方式只能是 fast 或 precise。');
    if (id !== undefined && this.active.has(id)) throw new SourceError('busy', '這個來源正在掃描，等它結束再修改。');
    try { await this.connectorOf({ type: 'folder', path, extensions }).check(); } catch (error) { throw new SourceError('field', (error as Error).message); }
    return this.store.update<SourcesFile, Source>(SOURCES_FILE, NO_SOURCES, (file) => {
      if (file.sources.some((s) => s.id !== id && s.name === name)) throw new SourceError('field', `已經有一個叫「${name}」的資料來源。`);
      if (id === undefined) {
        const created: Source = { id: newId(), name, type: 'folder', path, extensions, intervalMinutes, enabled, convertMode, createdAt: this.now().toISOString(), lastScanAt: null };
        return { value: { sources: [...file.sources, created] }, result: created };
      }
      const old = file.sources.find((s) => s.id === id);
      if (!old) throw new SourceError('missing', '沒有這個資料來源。');
      const updated: Source = { ...old, name, path, extensions, intervalMinutes, enabled, convertMode };
      return { value: { sources: file.sources.map((s) => (s.id === id ? updated : s)) }, result: updated };
    });
  }

  /** 移除來源的設定與文件紀錄。已經取回的原始檔留著（別的來源可能有同樣內容的檔案）。 */
  async remove(id: string): Promise<void> {
    if (this.active.has(id)) throw new SourceError('busy', '這個來源正在掃描，等它結束再移除。');
    await this.store.update<SourcesFile, void>(SOURCES_FILE, NO_SOURCES, (file) => {
      if (!file.sources.some((s) => s.id === id)) throw new SourceError('missing', '沒有這個資料來源。');
      return { value: { sources: file.sources.filter((s) => s.id !== id) }, result: undefined };
    });
    this.store.remove(docsFile(id));
  }

  docs(id: string, options: { status?: string; offset?: number; limit?: number } = {}): { total: number; docs: Doc[] } {
    this.find(id);
    const all = Object.values(this.store.read<DocsFile>(docsFile(id), { docs: {} }).docs)
      .filter((d) => !options.status || d.status === options.status)
      .sort((a, b) => (a.key < b.key ? -1 : 1));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const limit = Math.min(DOCS_PAGE_MAX, Math.max(1, Math.floor(options.limit ?? DOCS_PAGE_MAX)));
    return { total: all.length, docs: all.slice(offset, offset + limit) };
  }

  /** 最近的掃描紀錄，新的在前；進行中的那幾筆是即時的數字。 */
  runs(): Run[] {
    const live = new Map([...this.active.values()].map(({ run }) => [run.id, run]));
    return this.store.read(RUNS_FILE, NO_RUNS).runs.map((r) => live.get(r.id) ?? r).map((r) => ({ ...r, counts: { ...r.counts } }));
  }

  /** 開始掃描並立刻回傳；掃描在背景進行，進度從 runs() 讀。 */
  async scan(id: string, trigger: Run['trigger'] = 'manual'): Promise<Run> {
    const source = this.find(id);
    if (this.active.has(id)) throw new SourceError('busy', '這個來源已經在掃描了。');
    const run: Run = {
      id: newId(), sourceId: id, sourceName: source.name, trigger, state: 'running', phase: 'listing', startedAt: this.now().toISOString(), finishedAt: null,
      toFetch: 0, counts: { found: 0, added: 0, changed: 0, unchanged: 0, removed: 0, fetched: 0, failed: 0 }, errors: [],
    };
    // 先佔位再寫檔，兩個同時進來的請求不會都開始掃描
    let finish!: () => void;
    this.active.set(id, { run, done: new Promise<void>((resolve) => { finish = resolve; }) });
    await this.saveRun(run);
    void this.work(source, run).catch((error: Error) => {
      run.state = 'failed';
      run.error = error.message;
    }).then(async () => {
      run.phase = 'finished';
      run.finishedAt = this.now().toISOString();
      await this.saveRun(run).catch((error) => console.error(error));
      await this.store.update<SourcesFile, void>(SOURCES_FILE, NO_SOURCES, (file) => ({
        value: { sources: file.sources.map((s) => (s.id === id ? { ...s, lastScanAt: run.finishedAt } : s)) }, result: undefined,
      })).catch((error) => console.error(error));
      this.active.delete(id);
      finish();
      this.onScanDone?.();
    });
    return run;
  }

  /** 等所有進行中的掃描結束（測試與關機時用）。 */
  async whenIdle(): Promise<void> {
    while (this.active.size > 0) await Promise.all([...this.active.values()].map((a) => a.done));
  }

  private saveRun(run: Run): Promise<void> {
    return this.store.update<RunsFile, void>(RUNS_FILE, NO_RUNS, (file) => ({
      value: { runs: [{ ...run, counts: { ...run.counts }, errors: [...run.errors] }, ...file.runs.filter((r) => r.id !== run.id)].slice(0, RUNS_KEPT) }, result: undefined,
    }));
  }

  private async work(source: Source, run: Run): Promise<void> {
    const connector = this.connectorOf(source);
    await connector.check();
    const found = await connector.list();
    const file = this.store.read<DocsFile>(docsFile(source.id), { docs: {} });
    const docs = file.docs;
    run.counts.found = found.length;

    const seen = new Set<string>();
    const todo: FoundFile[] = [];
    for (const f of found) {
      seen.add(f.key);
      const old = docs[f.key];
      const same = old && old.status === 'waiting' && old.size === f.size && old.mtimeMs === f.mtimeMs && existsSync(this.store.path(old.original));
      if (same) run.counts.unchanged += 1; else todo.push(f);
    }
    for (const doc of Object.values(docs)) {
      if (!seen.has(doc.key) && doc.status !== 'removed') {
        doc.status = 'removed';
        delete doc.error;
        run.counts.removed += 1;
      }
    }
    run.toFetch = todo.length;
    run.phase = 'fetching';
    const flush = async () => { this.store.write(docsFile(source.id), file); await this.saveRun(run); };
    await flush();

    let next = 0;
    let sinceSave = 0;
    const worker = async () => {
      while (next < todo.length) {
        const f = todo[next];
        next += 1;
        const old = docs[f.key];
        try {
          const { hash, original } = await this.fetchOriginal(connector, f.key);
          const back = !old || old.hash === '' || old.status === 'removed'; // 第一次取回，或移除後又出現
          const sameContent = !back && old.hash === hash;
          if (back) run.counts.added += 1; else if (sameContent) run.counts.unchanged += 1; else run.counts.changed += 1;
          const revision = sameContent ? old.revision : (old?.revision ?? 0) + 1;
          docs[f.key] = { key: f.key, size: f.size, mtimeMs: f.mtimeMs, hash, original, status: 'waiting', revision, fetchedAt: this.now().toISOString() };
          run.counts.fetched += 1;
        } catch (error) {
          const message = (error as Error).message;
          docs[f.key] = { ...(old ?? { key: f.key, hash: '', original: '', revision: 0, fetchedAt: null }), size: f.size, mtimeMs: f.mtimeMs, status: 'failed', error: message };
          run.counts.failed += 1;
          if (run.errors.length < RUN_ERRORS_KEPT) run.errors.push({ key: f.key, message });
        }
        sinceSave += 1;
        if (sinceSave >= SAVE_EVERY_DOCS) { sinceSave = 0; await flush(); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, todo.length) }, worker));
    await flush();
    run.state = 'done';
  }

  /** 把一份文件複製進 originals/，邊複製邊算雜湊。 */
  private async fetchOriginal(connector: Connector, key: string): Promise<{ hash: string; original: string }> {
    const dir = this.store.dir(ORIGINALS_DIR);
    const tmp = `${dir}/incoming-${newId()}.tmp`;
    const hasher = createHash('sha256');
    try {
      await pipeline(connector.open(key), async function* (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) { hasher.update(chunk); yield chunk; }
      }, createWriteStream(tmp));
      const hash = hasher.digest('hex');
      const original = `${ORIGINALS_DIR}/${hash.slice(0, HASH_DIR_CHARS)}/${hash}${extname(key).toLowerCase()}`;
      const final = this.store.path(original);
      if (!existsSync(final)) {
        this.store.dir(`${ORIGINALS_DIR}/${hash.slice(0, HASH_DIR_CHARS)}`);
        renameSync(tmp, final);
      }
      return { hash, original };
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  /** 啟動排程：把上次沒跑完的掃描接著做，之後每隔一段時間檢查哪些來源該掃描了。 */
  async start(): Promise<void> {
    const interrupted = this.store.read(RUNS_FILE, NO_RUNS).runs.filter((r) => r.state === 'running' && !this.active.has(r.sourceId));
    if (interrupted.length > 0) {
      const ids = new Set(interrupted.map((r) => r.id));
      await this.store.update<RunsFile, void>(RUNS_FILE, NO_RUNS, (file) => ({
        value: { runs: file.runs.map((r) => (ids.has(r.id) ? { ...r, state: 'interrupted' as const, phase: 'finished' as const, finishedAt: this.now().toISOString(), error: '後端在掃描途中被關閉，已自動接著做。' } : r)) },
        result: undefined,
      }));
      const known = new Set(this.store.read(SOURCES_FILE, NO_SOURCES).sources.filter((s) => s.enabled).map((s) => s.id));
      for (const sourceId of new Set(interrupted.map((r) => r.sourceId))) if (known.has(sourceId)) await this.scan(sourceId, 'resume');
    }
    this.timer = setInterval(() => { void this.tick().catch((error) => console.error(error)); }, SCHEDULER_TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 掃描所有到期的來源。排程每次觸發時呼叫；測試直接呼叫。 */
  async tick(): Promise<Run[]> {
    const started: Run[] = [];
    for (const source of this.store.read(SOURCES_FILE, NO_SOURCES).sources) {
      if (!source.enabled || source.intervalMinutes === 0 || this.active.has(source.id)) continue;
      const due = source.lastScanAt === null || Date.parse(source.lastScanAt) + source.intervalMinutes * MS_PER_MINUTE <= this.now().getTime();
      if (due) started.push(await this.scan(source.id, 'schedule'));
    }
    return started;
  }
}
