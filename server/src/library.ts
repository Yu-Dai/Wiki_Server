// 我的知識庫：每個使用者加入了哪些知識庫、各自開或關、怎麼分成群組。一個使用者一個檔（library/<帳號>.json）。
import type { JsonStore } from './store.ts';

const GROUP_NAME_MAX_CHARS = 30;
const MAX_ITEMS = 500;

export type LibraryEntry = { id: string; on: boolean };
export type LibraryItem = ({ type: 'kb' } & LibraryEntry) | { type: 'group'; name: string; items: LibraryEntry[] };
type LibraryFile = { items: LibraryItem[] };

export class LibraryError extends Error {}

const fileOf = (account: string) => `library/${account}.json`;

function parseEntry(raw: unknown, allowed: Set<string>, seen: Set<string>): LibraryEntry {
  const entry = raw as { id?: unknown; on?: unknown };
  if (!entry || typeof entry.id !== 'string' || typeof entry.on !== 'boolean') throw new LibraryError('每個知識庫要有 id（文字）與 on（true 或 false）。');
  if (!allowed.has(entry.id)) throw new LibraryError(`沒有「${entry.id}」這個知識庫，或你沒有權限使用它。`);
  if (seen.has(entry.id)) throw new LibraryError(`知識庫「${entry.id}」重複出現。`);
  seen.add(entry.id);
  return { id: entry.id, on: entry.on };
}

export class Library {
  private readonly store: JsonStore;

  constructor(store: JsonStore) {
    this.store = store;
  }

  /** 讀出某個人的清單。已經不存在或不再看得到的知識庫會從結果裡拿掉；空的群組也拿掉。 */
  get(account: string, visible: Set<string>): LibraryItem[] {
    const out: LibraryItem[] = [];
    for (const item of this.store.read<LibraryFile>(fileOf(account), { items: [] }).items) {
      if (item.type === 'kb') {
        if (visible.has(item.id)) out.push(item);
      } else {
        const items = item.items.filter((e) => visible.has(e.id));
        if (items.length) out.push({ ...item, items });
      }
    }
    return out;
  }

  /** 整份取代。內容不合格時丟出 LibraryError，原本的清單不變。 */
  async put(account: string, raw: unknown, visible: Set<string>): Promise<LibraryItem[]> {
    if (!Array.isArray(raw)) throw new LibraryError('items 必須是陣列。');
    if (raw.length > MAX_ITEMS) throw new LibraryError(`最多 ${MAX_ITEMS} 個項目。`);
    const seen = new Set<string>();
    const items: LibraryItem[] = raw.map((rawItem) => {
      const item = rawItem as { type?: unknown; name?: unknown; items?: unknown };
      if (item?.type === 'kb') return { type: 'kb', ...parseEntry(item, visible, seen) };
      if (item?.type === 'group') {
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        if (!name || name.length > GROUP_NAME_MAX_CHARS) throw new LibraryError(`群組名稱必填，最多 ${GROUP_NAME_MAX_CHARS} 個字。`);
        if (!Array.isArray(item.items) || item.items.length === 0) throw new LibraryError(`群組「${name}」裡至少要有一個知識庫。`);
        return { type: 'group', name, items: item.items.map((e) => parseEntry(e, visible, seen)) };
      }
      throw new LibraryError('每個項目的 type 只能是 kb 或 group。');
    });
    await this.store.update<LibraryFile, void>(fileOf(account), { items: [] }, () => ({ value: { items }, result: undefined }));
    return items;
  }
}
