// 把一份轉好的文件寫進知識庫。這裡是 llm-wiki 的「派工者」：照 wiki-maintain 技能的分工，
// 先請模型當作者寫頁面、做到 kb ingest commit 通過，再用另一段全新的對話請模型當檢查者對照原文。
//
// 模型不能自己執行指令或改檔案。它用固定的文字格式回答（見 AUTHOR_RULES），由這裡代為寫檔、
// 呼叫 llm-wiki 的函式，再把結果回給它。格式檢查全部交給 llm-wiki，這裡不重做。
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { LlmError } from './llm.ts';
import type { ChatMessage, Llm } from './llm.ts';

const MAX_SOURCE_LINES = 5000;
const MAX_ROUNDS = 12;
const MAX_COMMIT_FAILURES = 3;
const MAX_READS_PER_ROUND = 8;
const CHECK_SOURCE_LINES = 400;
const TESTS_PER_SOURCE = 2;
const TEST_RANK = 3;
const NOTE_MAX_CHARS = 200;
const PAGE_PATH_RE = /^wiki\/[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+\.md$/;
const BLOCK_RE = /^=== FILE: (.+?) ===\n([\s\S]*?)\n=== END ===$/gm;
const line = (name: string) => new RegExp(`^=== ${name}: (.+?) ===$`, 'gm');

const AUTHOR_RULES = `你是作者，負責把一份來源文件整理成知識庫的頁面。品質優先於速度，只寫來源裡有的內容。

你不能自己執行指令或修改檔案。下面的說明裡提到 kb 指令的地方，改用這些格式回答，程式會替你執行：

- 新增或修改頁面：輸出整份檔案內容（不是只寫改動的部分）
=== FILE: wiki/<分類>/<名稱>.md ===
（檔案的完整內容，從 --- 開頭的欄位寫起）
=== END ===

- 想看某個既有頁面或 SCHEMA.md 的內容再決定：
=== READ: wiki/<分類>/<名稱>.md ===
（只要求讀取時先不要輸出 FILE；程式會把內容給你，你再繼續）

- 說明裡要你執行 kb ingest keep <頁面代號> 時：
=== KEEP: <頁面代號> ===

- 用一句話說明這次整理讓知識庫多了什麼（給使用者看的更新摘要，不要寫檔名）：
=== SUMMARY: <一句話> ===

來源的所有段落已經一次附在下面，不用再要求 kb ingest part。
你輸出 FILE 或 KEEP 之後，程式會自動執行 kb ingest commit。沒通過時會把錯誤訊息給你，你再把需要修正的檔案整份重新輸出。
除了上面這些格式，不要輸出其他說明文字。`;

const CHECKER_RULES = `你是檢查者。作者剛寫好下面這一頁，請對照它引用的來源原文檢查，找這三種問題：
1. 頁面寫的內容，在引用的原文裡找不到依據。
2. 頁面寫的數值、名稱、步驟順序與原文不一致。
3. 來源引用指到的位置與頁面內容無關。

只能依原文修正：刪掉沒有依據的內容，把不一致的地方改成與原文相同，把引用改到正確的位置。不要補充原文沒有的內容，也不要改寫沒有問題的句子。

回答格式（不要輸出其他文字）：
- 沒有問題：
=== OK ===
- 有問題：輸出修正後的整份檔案，並用一句話說明改了哪裡、為什麼
=== FILE: <原本的檔案路徑> ===
（檔案的完整內容）
=== END ===
=== NOTE: <改了哪一句、為什麼> ===
- 另外可以為這一頁出一題檢索測試，關鍵字用使用者實際會問的詞，用逗號分開：
=== TEST: <關鍵字>,<關鍵字> ===`;

type Result = { code: number; text: string };
type Ref = { ok: true; path: string; startLine: number; endLine: number; lines: string[] } | { ok: false; reason: string };
/** 這裡用到的 llm-wiki 函式 */
export type WikiIngest = {
  ingestStart: (root: string, source?: string) => Result;
  ingestPart: (root: string, n: number) => Result;
  ingestKeep: (root: string, ids: string[]) => Result;
  ingestCommit: (root: string) => Result;
  ingestAbort: (root: string) => Result;
  editCommit: (root: string, note: string) => Result;
  queryTestAdd: (root: string, opts: { terms: string; expect: string; rank: number }) => Result;
  resolveSourceRef: (root: string, ref: string) => Ref;
  readProvenance: (root: string) => { sources: Record<string, { hash: string } | undefined> };
  hashFile: (abs: string) => string;
  loadKb: (root: string) => { pages: Map<string, { sources: { ref: string }[] }> };
};

export type IngestInput = {
  /** 轉好的文字檔（絕對路徑） */
  textAbs: string;
  /** 轉檔附帶的圖片資料夾（絕對路徑）；沒有就是 null */
  assetsAbs: string | null;
  /** 要放進知識庫的位置，例如 raw/<來源代號>/規格/spec.md */
  raw: string;
};
export type IngestOutcome = {
  created: string[];
  updated: string[];
  /** 給使用者看的一句話更新摘要 */
  summary: string;
  /** 檢查者修正了什麼；以及檢查沒做完時的說明 */
  checkNotes: string[];
  tests: number;
  /** 內容和上次處理時一樣，沒有重做 */
  unchanged: boolean;
};

/** 這一份文件沒辦法寫進知識庫（不是模型端點故障）。 */
export class IngestError extends Error {}

const firstLine = (text: string) => text.split('\n')[0]!.replace(/^\[錯誤\]\s*/, '');
const all = (text: string, re: RegExp) => [...text.matchAll(re)].map((m) => m[1]!.trim());

/** 把來源裡的位置變成 raw/ 底下安全的路徑：引用語法用到的 # : 與空白等字元換成底線。 */
export function rawPathFor(sourceId: string, key: string, converted: boolean): string {
  const safe = key.split('/').map((seg) => seg.replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^\.+/, '_'));
  return `raw/${sourceId}/${safe.join('/')}${converted ? '.md' : ''}`;
}

export class Ingester {
  private readonly wiki: WikiIngest;
  private readonly llm: Llm;

  constructor(wiki: WikiIngest, llm: Llm) {
    this.wiki = wiki;
    this.llm = llm;
  }

  /** 處理一份文件。模型端點故障時丟出 LlmError（知識庫已還原），這份文件有問題時丟出 IngestError。 */
  async ingest(root: string, input: IngestInput): Promise<IngestOutcome> {
    const { wiki } = this;
    wiki.ingestAbort(root); // 上次被中斷留下的半成品先清掉
    const rawAbs = join(root, ...input.raw.split('/'));
    mkdirSync(dirname(rawAbs), { recursive: true });
    writeFileSync(rawAbs, readFileSync(input.textAbs));
    if (input.assetsAbs && existsSync(input.assetsAbs)) cpSync(input.assetsAbs, join(dirname(rawAbs), basename(input.assetsAbs)), { recursive: true });

    if (wiki.readProvenance(root).sources[input.raw]?.hash === wiki.hashFile(rawAbs)) {
      return { created: [], updated: [], summary: '', checkNotes: [], tests: 0, unchanged: true };
    }
    try {
      const { created, updated, summary } = await this.author(root, input.raw);
      const check = await this.check(root, input.raw, [...created, ...updated]);
      const counted = [created.length ? `新增 ${created.length} 頁` : '', updated.length ? `更新 ${updated.length} 頁` : ''].filter(Boolean).join('、');
      return { created, updated, summary: summary || counted || '來源有更新，既有頁面不用修改', ...check, unchanged: false };
    } catch (error) {
      wiki.ingestAbort(root);
      throw error;
    }
  }

  private async author(root: string, raw: string): Promise<{ created: string[]; updated: string[]; summary: string }> {
    const { wiki } = this;
    const start = wiki.ingestStart(root, raw);
    if (start.code !== 0) throw new IngestError(firstLine(start.text));
    const lines = Number(/共 (\d+) 行/.exec(start.text)?.[1] ?? 0);
    if (lines > MAX_SOURCE_LINES) throw new IngestError(`這份來源有 ${lines} 行，超過 ${MAX_SOURCE_LINES} 行。一次讀完再寫品質會下降，請按章節拆成幾個檔案再放回來源。`);
    const parts = Number(/分 (\d+) 段/.exec(start.text)?.[1] ?? 1);
    const rest = Array.from({ length: Math.max(0, parts - 1) }, (_, i) => wiki.ingestPart(root, i + 2).text);
    const schema = existsSync(join(root, 'SCHEMA.md')) ? `== SCHEMA.md ==\n${readFileSync(join(root, 'SCHEMA.md'), 'utf8')}` : '';
    const messages: ChatMessage[] = [{ role: 'system', content: AUTHOR_RULES }, { role: 'user', content: [start.text, ...rest, schema].filter(Boolean).join('\n\n') }];

    let summary = '';
    let lastError = '';
    for (let round = 0, failures = 0; round < MAX_ROUNDS && failures < MAX_COMMIT_FAILURES; round += 1) {
      const reply = (await this.llm.chat(messages)).replace(/\r\n/g, '\n');
      messages.push({ role: 'assistant', content: reply });
      const files = [...reply.matchAll(BLOCK_RE)].map((m) => ({ path: m[1]!.trim(), content: m[2]! }));
      const keeps = all(reply, line('KEEP'));
      const reads = all(reply, line('READ'));
      summary = all(reply, line('SUMMARY')).at(-1) ?? summary;

      if (files.length === 0 && keeps.length === 0) {
        if (reads.length > 0) {
          messages.push({ role: 'user', content: reads.slice(0, MAX_READS_PER_ROUND).map((p) => this.readForModel(root, p)).join('\n\n') });
          continue;
        }
        failures += 1;
        lastError = '模型的回答裡沒有任何 FILE 或 KEEP';
        messages.push({ role: 'user', content: '你的回答裡沒有 === FILE: … === 區塊。請照規定的格式輸出頁面的完整內容。' });
        continue;
      }
      const problems: string[] = [];
      for (const file of files) {
        if (PAGE_PATH_RE.test(file.path)) this.writePage(root, file.path, file.content);
        else problems.push(`[錯誤] 路徑「${file.path}」不合格：只能寫 wiki/<分類>/<名稱>.md，分類與名稱用小寫英數加連字號。`);
      }
      if (keeps.length > 0) {
        const kept = wiki.ingestKeep(root, keeps);
        if (kept.code !== 0) problems.push(kept.text);
      }
      const commit = problems.length === 0 ? wiki.ingestCommit(root) : { code: 1, text: problems.join('\n') };
      if (commit.code === 0) return { ...this.changedPages(commit.text), summary };
      failures += 1;
      lastError = firstLine(commit.text);
      messages.push({ role: 'user', content: `${commit.text}\n\n請把需要修正的檔案整份重新輸出（=== FILE: … === 到 === END ===）。` });
    }
    throw new IngestError(`模型寫的頁面連續沒有通過檢查，已還原。最後一次的問題：${lastError}`);
  }

  private readForModel(root: string, path: string): string {
    const ok = path === 'SCHEMA.md' || PAGE_PATH_RE.test(path);
    const abs = join(root, ...path.split('/'));
    if (!ok || !existsSync(abs)) return `== ${path} ==\n（沒有這個檔案）`;
    return `== ${path} ==\n${readFileSync(abs, 'utf8')}`;
  }

  private writePage(root: string, path: string, content: string): void {
    const abs = join(root, ...path.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `${content.replace(/\s+$/, '')}\n`);
  }

  /** 從 kb ingest commit 成功的輸出讀出新增與更新了哪些頁面。 */
  private changedPages(text: string): { created: string[]; updated: string[] } {
    const pick = (label: string) => new RegExp(`^- ${label} \\d+ 頁：(.+)$`, 'm').exec(text)?.[1]?.split('、').map((s) => s.trim()) ?? [];
    return { created: pick('新增'), updated: pick('更新') };
  }

  /** 檢查者：一頁一段全新的對話。檢查沒做完不影響作者已經寫好的頁面，只留下說明。 */
  private async check(root: string, raw: string, pageIds: string[]): Promise<{ checkNotes: string[]; tests: number }> {
    const { wiki } = this;
    const notes: string[] = [];
    const tests: { terms: string; expect: string }[] = [];
    let edited = false;
    try {
      const pages = wiki.loadKb(root).pages;
      for (const id of pageIds) {
        const path = `wiki/${id}.md`;
        const abs = join(root, ...path.split('/'));
        if (!existsSync(abs)) continue;
        const refs = (pages.get(id)?.sources ?? []).map(({ ref }) => {
          const r = wiki.resolveSourceRef(root, ref);
          if (!r.ok) return `== 來源引用 ${ref} ==\n（解析不了：${r.reason}）`;
          const shown = r.lines.slice(0, CHECK_SOURCE_LINES).map((l, i) => `${String(r.startLine + i).padStart(5)}  ${l}`);
          return `== 來源引用 ${ref}（第 ${r.startLine}-${r.endLine} 行）==\n${shown.join('\n')}${r.lines.length > CHECK_SOURCE_LINES ? '\n（後面還有，只列出前面的部分）' : ''}`;
        });
        const reply = (await this.llm.chat([
          { role: 'system', content: CHECKER_RULES },
          { role: 'user', content: [`== 要檢查的頁面 ${path} ==`, readFileSync(abs, 'utf8'), ...refs].join('\n\n') },
        ])).replace(/\r\n/g, '\n');
        const fixed = [...reply.matchAll(BLOCK_RE)].find((m) => m[1]!.trim() === path);
        if (fixed) {
          this.writePage(root, path, fixed[2]!);
          edited = true;
          notes.push(`${id}：${all(reply, line('NOTE')).join('；') || '檢查者修正了內容'}`);
        }
        const terms = all(reply, line('TEST'))[0];
        if (terms && tests.length < TESTS_PER_SOURCE) tests.push({ terms, expect: id });
      }
      if (edited) {
        const note = `檢查 ${raw}：${notes.join('；')}`.replace(/\s+/g, ' ').slice(0, NOTE_MAX_CHARS);
        const commit = wiki.editCommit(root, note);
        if (commit.code !== 0) {
          wiki.ingestAbort(root);
          notes.length = 0;
          notes.push(`檢查者的修正沒有通過格式檢查，已還原成作者的版本：${firstLine(commit.text)}`);
        }
      }
    } catch (error) {
      if (!(error instanceof LlmError)) throw error;
      wiki.ingestAbort(root);
      notes.length = 0;
      notes.push(`檢查沒有做完（${error.message}），頁面是作者寫的版本，還沒有對照原文檢查過。`);
      return { checkNotes: notes, tests: 0 };
    }
    // 現在就不會通過的題目 llm-wiki 不會收，這裡不強求
    const added = tests.filter((t) => wiki.queryTestAdd(root, { ...t, rank: TEST_RANK }).code === 0).length;
    return { checkNotes: notes, tests: added };
  }
}
