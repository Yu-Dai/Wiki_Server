// 對話：每個使用者的每一段對話存成一個檔（chats/<帳號>/<id>.json）。
// 提問後立刻回應，回答在背景進行；前端重新讀取這段對話就看得到查詢的步驟與最後的回答。
import { randomBytes } from 'node:crypto';
import { AnswerError } from './answer.ts';
import type { Answerer, AskKb, FileRef, PageRef, Turn } from './answer.ts';
import { LlmError } from './llm.ts';
import type { JsonStore } from './store.ts';

const ID_BYTES = 8;
const ID_RE = /^[0-9a-f]{16}$/;
const TITLE_CHARS = 40;
const QUESTION_MAX_CHARS = 4_000;
const INTERRUPTED = '伺服器在回答途中重新啟動，這個問題沒有回答完。請再問一次。';

export type Message = {
  role: 'user' | 'assistant';
  text: string;
  at: string;
  /** 只有助理的訊息有：working 是還在查詢 */
  status?: 'working' | 'done' | 'failed';
  /** 查詢的經過，一步一句 */
  steps?: string[];
  refs?: PageRef[];
  files?: FileRef[];
  /** 這一題查了哪些知識庫（提問當下啟用的） */
  kbs?: string[];
};
export type Chat = { id: string; title: string; createdAt: string; updatedAt: string; messages: Message[] };
export type ChatSummary = Pick<Chat, 'id' | 'title' | 'updatedAt'>;

export class ChatError extends Error {
  readonly code: 'field' | 'missing' | 'busy';
  constructor(code: 'field' | 'missing' | 'busy', message: string) {
    super(message);
    this.code = code;
  }
}

const dirOf = (account: string) => `chats/${account}`;
const fileOf = (account: string, id: string) => `${dirOf(account)}/${id}.json`;

export class Chats {
  private readonly store: JsonStore;
  private readonly answerer: Answerer;
  private readonly now: () => Date;
  /** 正在回答的對話，以記憶體裡的這一份為準 */
  private readonly running = new Map<string, { chat: Chat; done: Promise<void> }>();

  constructor(store: JsonStore, answerer: Answerer, now: () => Date = () => new Date()) {
    this.store = store;
    this.answerer = answerer;
    this.now = now;
  }

  private load(account: string, id: string): Chat {
    const live = this.running.get(fileOf(account, id));
    if (live) return live.chat;
    const chat = ID_RE.test(id) ? this.store.read<Chat | null>(fileOf(account, id), null) : null;
    if (!chat) throw new ChatError('missing', '沒有這段對話。');
    // 檔案裡還停在查詢中、但已經沒有在跑：上一次是被重新啟動打斷的
    for (const m of chat.messages) if (m.status === 'working') Object.assign(m, { status: 'failed', text: INTERRUPTED });
    return chat;
  }

  /** 這個人的所有對話，最近用過的在前。 */
  list(account: string): ChatSummary[] {
    return this.store.list(dirOf(account))
      .map((id) => this.load(account, id))
      .map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  get(account: string, id: string): Chat {
    return structuredClone(this.load(account, id));
  }

  remove(account: string, id: string): void {
    this.load(account, id);
    if (this.running.has(fileOf(account, id))) throw new ChatError('busy', '這段對話還在回答，等它結束再刪除。');
    this.store.remove(fileOf(account, id));
  }

  /**
   * 提問。id 沒給就開一段新的對話。回傳時問題已經存好，回答在背景進行。
   * @param kbs 這個人目前啟用、而且看得到的知識庫
   */
  ask(account: string, id: string | undefined, rawQuestion: unknown, kbs: AskKb[]): Chat {
    const question = typeof rawQuestion === 'string' ? rawQuestion.trim() : '';
    if (!question) throw new ChatError('field', '請輸入問題。');
    if (question.length > QUESTION_MAX_CHARS) throw new ChatError('field', `問題最多 ${QUESTION_MAX_CHARS} 個字。`);
    if (kbs.length === 0) throw new ChatError('field', '你還沒有啟用任何知識庫。請到「我的知識庫」加入並啟用至少一個，再回來提問。');
    const at = this.now().toISOString();
    const chat: Chat = id === undefined ? { id: randomBytes(ID_BYTES).toString('hex'), title: question.length > TITLE_CHARS ? `${question.slice(0, TITLE_CHARS)}…` : question, createdAt: at, updatedAt: at, messages: [] } : this.load(account, id);
    const file = fileOf(account, chat.id);
    if (this.running.has(file)) throw new ChatError('busy', '上一個問題還在回答，等它結束再問下一個。');

    const history: Turn[] = chat.messages.filter((m) => m.role === 'user' || m.status === 'done').map((m) => ({ role: m.role, text: m.text }));
    const reply: Message = { role: 'assistant', text: '', at, status: 'working', steps: [], kbs: kbs.map((k) => k.name) };
    chat.messages.push({ role: 'user', text: question, at }, reply);
    chat.updatedAt = at;
    const save = () => this.store.write(file, chat);
    save();

    const done = this.answerer.answer(kbs, history, question, (label) => { reply.steps!.push(label); save(); })
      .then((answer) => { Object.assign(reply, { status: 'done', ...answer }); })
      .catch((error: unknown) => {
        console.error(`[對話 ${account}/${chat.id}]`, error);
        reply.status = 'failed';
        reply.text = error instanceof LlmError ? '模型端點現在連不上，沒辦法回答。請稍後再問一次；一直這樣的話請通知管理員。'
          : error instanceof AnswerError ? '模型沒有給出可用的回答。請換個問法再問一次。'
            : '回答時發生沒有預期到的錯誤，細節已記在伺服器的紀錄裡。';
      })
      .then(() => {
        reply.at = chat.updatedAt = this.now().toISOString();
        save();
        this.running.delete(file);
      });
    this.running.set(file, { chat, done });
    return structuredClone(chat);
  }

  /** 等所有正在回答的問題結束（測試用）。 */
  async whenIdle(): Promise<void> {
    while (this.running.size) await Promise.all([...this.running.values()].map((r) => r.done));
  }
}
