// 問答：依使用者啟用的知識庫查詢並回答。
//
// 查詢用的是 llm-wiki 給 MCP 的那一組唯讀工具（目錄、搜尋、讀頁面、讀原文），這裡不另外寫一套。
// 模型不用工具呼叫（D23）：它用固定的文字指令說要查什麼，程式代查後把結果交回去，直到它寫出回答。
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChatMessage, Llm } from './llm.ts';

const MAX_ROUNDS = 8;
const MAX_COMMANDS_PER_ROUND = 4;
const MAX_HISTORY_MESSAGES = 6;
const HISTORY_MESSAGE_CHARS = 4_000;
const MAX_MOUNT_SETS = 20;
const STEP_LABEL_CHARS = 60;
const ANSWER_MARK = '=== ANSWER ===';
const COMMAND_RE = /^=== (SEARCH RAW|SEARCH|GREP RAW|GREP|LIST|READ|RAW): (.+?) ===\s*$/gm;
const CITATION_RE = /\[\[([^\]\n]+)\]\]/g;

export const ANSWER_RULES = `你是知識庫助理，替公司同仁查詢內部知識庫並回答問題。你不能直接讀檔，要用下面的指令請程式代查，程式會把結果放在下一則訊息。

指令（每個指令單獨一行，一次回覆最多 ${MAX_COMMANDS_PER_ROUND} 個）：
=== SEARCH: 關鍵字, 關鍵字 ===
  用關鍵字搜尋頁面，任一個命中就算。這是關鍵字比對，不是語意搜尋：中文、英文、縮寫、同義詞都列上。
=== SEARCH RAW: 關鍵字, 關鍵字 ===
  搜尋原始來源檔。
=== GREP: regex 樣式 ===
  逐行比對頁面，找函式名、位址、錯誤碼這類有固定格式的東西。改成 GREP RAW 就是比對原始來源檔。
=== LIST: 知識庫代號 ===
  列出這個知識庫的頁面目錄。
=== READ: 知識庫代號:分類/名稱, 知識庫代號:分類/名稱 ===
  讀頁面全文。
=== RAW: 知識庫代號:raw/檔名#章節 ===
  讀頁面「來源」列出的原始段落；也可以寫成 知識庫代號:raw/檔名:L10-L40。

查詢結果裡的「下一步」用的是另一種寫法（SearchWiki、ReadWiki、FetchRaw、GetWikiInfo），請換成上面對應的指令。

查到足夠的內容後，用這個格式回答，回答之後不要再寫任何指令：
${ANSWER_MARK}
（回答內容，繁體中文，可以用 markdown）

回答的規則：
- 只根據查到的內容回答。知識庫裡沒有的要明說查不到，不要自己編。
- 每個重點後面用 [[知識庫代號:分類/名稱]] 註明依據的頁面，只能註明你用 READ 讀過的頁面。
- 先搜尋、再讀頁面、然後才回答；不要沒讀過頁面就回答知識庫裡的內容。`;

type MountedPage = { id: string; title: string; sources: { path: string }[] };
type MountedKb = { name: string; pages: Map<string, MountedPage> };
type MountSet = { get: (name: string) => MountedKb | null; names: () => string[]; refresh: () => void };
type Tool = (mounts: MountSet, args: Record<string, unknown>) => string;
type WikiTools = {
  Mounts: new (entries: string[], problems: string[], opts: { maxConfidentiality: string }) => MountSet;
  getWikiInfo: Tool; searchWikiTool: Tool; readWiki: Tool; fetchRaw: Tool;
  normalizePageRef: (ref: string) => { kb: string | null; id: string };
};

export type AskKb = { name: string; root: string };
export type PageRef = { kb: string; page: string; title: string };
export type FileRef = { kb: string; raw: string; name: string };
export type Answer = { text: string; refs: PageRef[]; files: FileRef[] };
export type Turn = { role: 'user' | 'assistant'; text: string };

/** 模型一直沒有照格式回答。 */
export class AnswerError extends Error {}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const list = (s: string) => s.split(/[,，、]/).map((x) => x.trim()).filter(Boolean);

export class Answerer {
  private readonly tools: WikiTools;
  private readonly llm: Llm;
  /** 知識庫裡的來源檔對回使用者可以下載的原始檔；沒有原始檔時回傳 null */
  private readonly originalName: (kb: string, raw: string) => string | null;
  private readonly mountSets = new Map<string, MountSet>();

  private constructor(tools: WikiTools, llm: Llm, originalName: (kb: string, raw: string) => string | null) {
    this.tools = tools;
    this.llm = llm;
    this.originalName = originalName;
  }

  static async open(llmWikiDir: string, llm: Llm, originalName: (kb: string, raw: string) => string | null): Promise<Answerer> {
    const load = (file: string) => import(pathToFileURL(join(llmWikiDir, 'src', 'mcp', file)).href) as Promise<Record<string, unknown>>;
    const tools = { ...(await load('mounts.js')), ...(await load('tools.js')) } as unknown as WikiTools;
    return new Answerer(tools, llm, originalName);
  }

  /** 同一組知識庫共用一份載入好的內容；知識庫有變動時 llm-wiki 會自己重新載入。 */
  private mount(kbs: AskKb[]): MountSet {
    const roots = kbs.map((k) => k.root).sort();
    const key = roots.join('\n');
    let set = this.mountSets.get(key);
    if (set) {
      this.mountSets.delete(key);
    } else {
      // 誰能用哪個知識庫由後端的可見範圍決定，這裡不再用機密等級擋一次
      set = new this.tools.Mounts(roots, [], { maxConfidentiality: 'confidential' });
      if (this.mountSets.size >= MAX_MOUNT_SETS) this.mountSets.delete(this.mountSets.keys().next().value!);
    }
    this.mountSets.set(key, set);
    set.refresh();
    return set;
  }

  /**
   * 回答一個問題。
   * @param history 這段對話先前的問與答，舊的在前
   * @param onStep 每查一次就回報一句給使用者看的說明
   */
  async answer(kbs: AskKb[], history: Turn[], question: string, onStep: (label: string) => void = () => undefined): Promise<Answer> {
    const mounts = this.mount(kbs);
    const messages: ChatMessage[] = [
      { role: 'system', content: ANSWER_RULES },
      ...history.slice(-MAX_HISTORY_MESSAGES).map((t): ChatMessage => ({ role: t.role, content: t.role === 'assistant' ? `${ANSWER_MARK}\n${clip(t.text, HISTORY_MESSAGE_CHARS)}` : clip(t.text, HISTORY_MESSAGE_CHARS) })),
      { role: 'user', content: `可以查詢的知識庫：\n${this.tools.getWikiInfo(mounts, {}).split('\n').filter((l) => !l.startsWith('下一步')).join('\n').trim()}\n\n問題：${question}` },
    ];
    let reminded = false;
    for (let round = 1; round <= MAX_ROUNDS; round += 1) {
      const reply = await this.llm.chat(messages);
      messages.push({ role: 'assistant', content: reply });
      const commands = [...reply.matchAll(COMMAND_RE)].slice(0, MAX_COMMANDS_PER_ROUND);
      const last = round === MAX_ROUNDS;
      if (commands.length && !last) {
        // 同一則回覆裡又有指令又有回答時，回答是還沒看到查詢結果就寫的，不採用
        const results = commands.map((m) => `【${m[0].trim()} 的結果】\n${this.run(mounts, m[1]!, m[2]!.trim(), onStep)}`);
        const closing = round === MAX_ROUNDS - 1 ? `\n\n已經到查詢次數的上限。請根據目前查到的內容，直接用 ${ANSWER_MARK} 回答；查不到的部分照實說。` : '';
        messages.push({ role: 'user', content: results.join('\n\n') + closing });
        continue;
      }
      const at = reply.indexOf(ANSWER_MARK);
      if (at >= 0) return this.finish(mounts, reply.slice(at + ANSWER_MARK.length));
      // 沒照格式：提醒一次；還是一樣就把整段文字當成回答，總比什麼都不給好
      if (reminded || last) return this.finish(mounts, reply);
      reminded = true;
      messages.push({ role: 'user', content: `你的回覆裡沒有指令，也沒有 ${ANSWER_MARK}。要查詢就寫指令（例如 === SEARCH: 關鍵字 ===），要回答就先寫一行 ${ANSWER_MARK}。` });
    }
    throw new AnswerError('模型沒有在查詢次數上限內回答。');
  }

  private run(mounts: MountSet, command: string, arg: string, onStep: (label: string) => void): string {
    const t = this.tools;
    const raw = command.endsWith('RAW') && command !== 'RAW';
    const scope = raw ? 'raw' : 'wiki';
    const where = raw ? '原始檔' : '頁面';
    if (command.startsWith('SEARCH')) {
      onStep(`搜尋${where}：${clip(list(arg).join('、'), STEP_LABEL_CHARS)}`);
      return t.searchWikiTool(mounts, { terms: list(arg), scope });
    }
    if (command.startsWith('GREP')) {
      onStep(`比對${where}：${clip(arg, STEP_LABEL_CHARS)}`);
      return t.searchWikiTool(mounts, { pattern: arg, scope });
    }
    if (command === 'LIST') {
      onStep(`看目錄：${clip(arg, STEP_LABEL_CHARS)}`);
      return t.getWikiInfo(mounts, { kb: arg });
    }
    if (command === 'READ') {
      onStep(`讀頁面：${clip(list(arg).join('、'), STEP_LABEL_CHARS)}`);
      return t.readWiki(mounts, { pages: list(arg) });
    }
    onStep(`讀原文：${clip(arg, STEP_LABEL_CHARS)}`);
    const colon = arg.indexOf(':');
    const hasKb = colon > 0 && !arg.slice(0, colon).includes('/');
    return t.fetchRaw(mounts, hasKb ? { kb: arg.slice(0, colon), path: arg.slice(colon + 1).trim() } : { path: arg });
  }

  /** 整理回答：只留下真的存在的頁面引用，並找出這些頁面的原始檔。 */
  private finish(mounts: MountSet, body: string): Answer {
    const refs: PageRef[] = [];
    const files: FileRef[] = [];
    const only = mounts.names().length === 1 ? mounts.names()[0]! : null;
    const text = body.replace(CITATION_RE, (_all, inner: string) => {
      const ref = this.tools.normalizePageRef(inner);
      const kb = mounts.get(ref.kb ?? only ?? '');
      const page = kb?.pages.get(ref.id);
      if (!kb || !page) return '';
      if (!refs.some((r) => r.kb === kb.name && r.page === page.id)) {
        refs.push({ kb: kb.name, page: page.id, title: page.title });
        for (const source of page.sources) {
          const name = this.originalName(kb.name, source.path);
          if (name && !files.some((f) => f.kb === kb.name && f.raw === source.path)) files.push({ kb: kb.name, raw: source.path, name });
        }
      }
      return `[[${kb.name}:${page.id}]]`;
    }).replace(/[ \t]+$/gm, '').trim();
    if (!text) throw new AnswerError('模型的回答是空的。');
    return { text, refs, files };
  }
}
