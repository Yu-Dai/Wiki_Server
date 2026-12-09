// 轉檔：把取回的原始檔變成 llm-wiki 收得下的文字檔。
//
// - Office 與 PDF 交給 to-markdown 技能的腳本（Python）。這裡不自己解析任何格式。
// - 本來就是文字的檔案（md、txt、程式碼…）直接使用，不用轉。
// - 轉好的結果依「內容雜湊＋轉檔方式」存在 converted/，同樣內容不會轉第二次，中斷後也不用重來。
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, openSync, readSync, closeSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { JsonStore } from './store.ts';

const CONVERTED_DIR = 'converted';
const RESULT_FILE = 'result.json';
const HASH_DIR_CHARS = 2;
const TMP_ID_BYTES = 6;
const SNIFF_BYTES = 8192;
const TIMEOUT_MS = { fast: 15 * 60_000, precise: 60 * 60_000 };
const OUTPUT_TAIL_CHARS = 600;
/** to-markdown 能轉的格式 */
const TO_MARKDOWN_EXTENSIONS = new Set(['.xlsx', '.csv', '.docx', '.pptx', '.pdf']);
/** 要請人先用 Office 另存成新格式的舊格式 */
const LEGACY_EXTENSIONS = new Set(['.xls', '.ppt', '.doc']);

export type ConvertMode = 'fast' | 'precise';
export type Converted = {
  /** 轉好的文字檔在資料夾裡的相對位置 */
  text: string;
  /** 轉檔時附帶的圖片資料夾（相對位置）；沒有圖片時是 null */
  assets: string | null;
  /** to-markdown 印出的檢查、警告、提醒，要讓管理員看得到 */
  notes: string[];
};

export class ConvertError extends Error {
  /** unsupported：這種檔案本來就不收；failed：應該轉得了但沒成功 */
  readonly kind: 'unsupported' | 'failed';
  constructor(kind: 'unsupported' | 'failed', message: string) {
    super(message);
    this.kind = kind;
  }
}

/** 檔案開頭看起來是不是文字：沒有 NUL，而且是合法的 UTF-8。 */
function looksLikeText(abs: string): boolean {
  const buffer = Buffer.alloc(SNIFF_BYTES);
  const fd = openSync(abs, 'r');
  let length: number;
  try { length = readSync(fd, buffer, 0, SNIFF_BYTES, 0); } finally { closeSync(fd); }
  const head = buffer.subarray(0, length);
  if (head.includes(0)) return false;
  // 最後幾個位元組可能剛好把一個字切一半，所以只要求前面的部分合法
  try { new TextDecoder('utf-8', { fatal: true }).decode(head, { stream: true }); return true; } catch { return false; }
}

export class Converter {
  private readonly store: JsonStore;
  private readonly script: string;
  private readonly python: string;

  constructor(store: JsonStore, options: { toMarkdownDir: string; python: string }) {
    this.store = store;
    this.script = join(options.toMarkdownDir, 'scripts', 'to_markdown.py');
    const bundled = join(options.toMarkdownDir, 'runtime', 'python.exe');
    this.python = existsSync(bundled) ? bundled : options.python;
  }

  /**
   * @param original 原始檔在資料夾裡的相對位置（originals/…）
   * @param key 文件在來源裡的位置，用來取得原本的檔名與副檔名
   */
  async convert(original: string, key: string, hash: string, mode: ConvertMode): Promise<Converted> {
    const ext = extname(key).toLowerCase();
    const name = basename(key);
    if (LEGACY_EXTENSIONS.has(ext)) throw new ConvertError('failed', `${ext} 是舊格式，沒辦法直接轉。請用 Office 開啟「${name}」，另存成 ${ext}x 再放回來源。`);
    if (!TO_MARKDOWN_EXTENSIONS.has(ext)) {
      if (looksLikeText(this.store.path(original))) return { text: original, assets: null, notes: [] };
      throw new ConvertError('unsupported', `不支援 ${ext || '沒有副檔名'} 這種檔案。`);
    }

    const outRel = `${CONVERTED_DIR}/${hash.slice(0, HASH_DIR_CHARS)}/${hash}-${mode}`;
    const cached = this.store.read<Converted | null>(`${outRel}/${RESULT_FILE}`, null);
    if (cached && existsSync(this.store.path(cached.text))) return cached;
    if (!existsSync(this.script)) throw new ConvertError('failed', `找不到 to-markdown：${this.script} 不存在。請把環境變數 WIKI_TO_MARKDOWN 設成 to-markdown 技能的資料夾。`);

    // 用原本的檔名轉，轉出來的標題與檔名才看得懂
    const work = this.store.dir(`${CONVERTED_DIR}/work-${randomBytes(TMP_ID_BYTES).toString('hex')}`);
    try {
      const input = join(this.store.dir(`${this.relative(work)}/in`), name);
      copyFileSync(this.store.path(original), input);
      const outDir = join(work, 'out');
      const output = await this.run([this.script, input, '-o', outDir, '--mode', mode], TIMEOUT_MS[mode]);
      const lines = output.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const produced = existsSync(outDir) ? readdirSync(outDir).filter((f) => f.endsWith('.md')) : [];
      if (output.code !== 0 || produced.length !== 1) {
        const reason = lines.find((l) => /^\[(失敗|需要另存|略過)\]/.test(l)) ?? (output.text.trim().slice(-OUTPUT_TAIL_CHARS) || `to-markdown 結束代碼 ${output.code}，沒有產生輸出`);
        throw new ConvertError('failed', reason);
      }
      const md = produced[0]!;
      const assetsName = `${md.slice(0, -'.md'.length)}_assets`;
      const result: Converted = {
        text: `${outRel}/${md}`,
        assets: existsSync(join(outDir, assetsName)) ? `${outRel}/${assetsName}` : null,
        notes: lines.filter((l) => /^\[(警告|提醒)\]/.test(l) || (l.startsWith('[檢查]') && !l.includes('通過'))),
      };
      const final = this.store.path(outRel);
      rmSync(final, { recursive: true, force: true });
      this.store.dir(`${CONVERTED_DIR}/${hash.slice(0, HASH_DIR_CHARS)}`);
      renameSync(outDir, final);
      this.store.write(`${outRel}/${RESULT_FILE}`, result);
      return result;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  private relative(abs: string): string {
    return abs.slice(this.store.root.length + 1).split('\\').join('/');
  }

  private run(args: string[], timeoutMs: number): Promise<{ code: number | null; text: string }> {
    return new Promise((resolve, reject) => {
      // 強制 Python 用 UTF-8 輸出，Windows 預設的編碼會讓中文訊息變亂碼
      const child = spawn(this.python, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' } });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => chunks.push(c));
      child.stderr.on('data', (c: Buffer) => chunks.push(c));
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.on('error', (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(new ConvertError('failed', error.code === 'ENOENT' ? `找不到 Python（${this.python}）。請安裝 Python 3.8 以上，或把環境變數 WIKI_PYTHON 設成它的位置。` : `無法執行 to-markdown：${error.message}`));
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (signal) reject(new ConvertError('failed', `轉檔超過 ${timeoutMs / 60_000} 分鐘沒有完成，已經停止。`));
        else resolve({ code, text: Buffer.concat(chunks).toString('utf8') });
      });
    });
  }
}
