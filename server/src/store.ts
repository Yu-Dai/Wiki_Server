// JSON 檔儲存。這是整個後端唯一讀寫資料檔的地方，之後要換成資料庫只改這裡。
//
// - 每次讀取都從磁碟讀，所以手動改檔案（例如加一個帳號）不用重啟就生效。
// - 寫入先寫到暫存檔再改名，程式中途被關掉不會留下寫到一半的檔案。
// - 同一個檔案的「讀出、修改、寫回」排隊執行，同時進來的請求不會互相蓋掉。
//   這只保護同一個行程；目前後端是單一行程。
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

const TMP_SUFFIX_BYTES = 6;
const JSON_INDENT = 2;

export class StoreError extends Error {}

export class JsonStore {
  readonly root: string;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(root: string) {
    this.root = resolve(root);
    mkdirSync(this.root, { recursive: true });
  }

  /** 把相對路徑轉成資料夾內的絕對路徑；不允許跑到資料夾外面。 */
  path(rel: string): string {
    const abs = resolve(this.root, rel);
    if (abs !== this.root && !abs.startsWith(this.root + sep)) throw new StoreError(`路徑超出資料夾：${rel}`);
    return abs;
  }

  /** 讀取一個 JSON 檔；檔案不存在時回傳 fallback。內容壞掉時丟出錯誤並指出是哪個檔案。 */
  read<T>(rel: string, fallback: T): T {
    const abs = this.path(rel);
    if (!existsSync(abs)) return fallback;
    const text = readFileSync(abs, 'utf8');
    try {
      return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as T;
    } catch (error) {
      throw new StoreError(`${abs} 不是合法的 JSON（${(error as Error).message}）。請修正這個檔案，或從備份還原。`);
    }
  }

  write(rel: string, value: unknown): void {
    const abs = this.path(rel);
    mkdirSync(dirname(abs), { recursive: true });
    const tmp = `${abs}.${randomBytes(TMP_SUFFIX_BYTES).toString('hex')}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(value, null, JSON_INDENT)}\n`);
    renameSync(tmp, abs);
  }

  /** 讀出、修改、寫回。同一個檔案的 update 依序執行。fn 回傳要寫回的值與要交給呼叫者的結果。 */
  update<T, R>(rel: string, fallback: T, fn: (current: T) => { value: T; result: R } | Promise<{ value: T; result: R }>): Promise<R> {
    const previous = this.queues.get(rel) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      const { value, result } = await fn(this.read(rel, fallback));
      this.write(rel, value);
      return result;
    });
    this.queues.set(rel, run);
    void run.finally(() => { if (this.queues.get(rel) === run) this.queues.delete(rel); }).catch(() => undefined);
    return run;
  }

  remove(rel: string): void {
    rmSync(this.path(rel), { force: true });
  }

  /** 列出某個子資料夾裡的 JSON 檔（不含副檔名）。 */
  list(relDir: string): string[] {
    const abs = this.path(relDir);
    if (!existsSync(abs)) return [];
    return readdirSync(abs).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -'.json'.length)).sort();
  }

  dir(rel: string): string {
    const abs = this.path(rel);
    mkdirSync(abs, { recursive: true });
    return abs;
  }

  join(...parts: string[]): string {
    return join(...parts).split(sep).join('/');
  }
}
