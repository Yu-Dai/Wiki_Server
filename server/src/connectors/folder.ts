// 資料夾連接器：本機資料夾或網路資料夾（Windows 的 \\主機\分享\路徑）。
// 用執行後端的那個帳號的權限讀取。
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Readable } from 'node:stream';
import type { Connector, FoundFile } from './types.ts';

// Office 開啟檔案時產生的暫存檔、系統檔與隱藏檔不是文件
const SKIP_NAME_RE = /^(~\$|\.)|^(thumbs\.db|desktop\.ini)$/i;
const UNC_RE = /^\\\\[^\\]+\\[^\\]+/;

export const isFolderPath = (path: string) => isAbsolute(path) || UNC_RE.test(path);

export class FolderConnector implements Connector {
  private readonly root: string;
  private readonly extensions: Set<string>;

  constructor(root: string, extensions: string[]) {
    this.root = root;
    this.extensions = new Set(extensions);
  }

  async check(): Promise<void> {
    let info;
    try { info = await stat(this.root); } catch (error) {
      throw new Error(`伺服器讀不到「${this.root}」（${(error as NodeJS.ErrnoException).code ?? (error as Error).message}）。請確認路徑沒有打錯，而且執行後端的帳號有權限讀取。`);
    }
    if (!info.isDirectory()) throw new Error(`「${this.root}」不是資料夾。`);
  }

  async list(): Promise<FoundFile[]> {
    const found: FoundFile[] = [];
    const walk = async (rel: string): Promise<void> => {
      for (const entry of await readdir(join(this.root, rel), { withFileTypes: true })) {
        if (SKIP_NAME_RE.test(entry.name)) continue;
        const key = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { await walk(key); continue; }
        if (!entry.isFile()) continue;
        const dot = entry.name.lastIndexOf('.');
        const ext = dot > 0 ? entry.name.slice(dot + 1).toLowerCase() : '';
        if (this.extensions.size > 0 && !this.extensions.has(ext)) continue;
        const info = await stat(join(this.root, key));
        found.push({ key, size: info.size, mtimeMs: Math.floor(info.mtimeMs) });
      }
    };
    await walk('');
    return found.sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  open(key: string): Readable {
    return createReadStream(join(this.root, ...key.split('/')));
  }
}
