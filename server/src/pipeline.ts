// pipeline：把取回的文件一步一步整理進知識庫。程式負責排隊、記錄、重試；模型只負責判斷。
//
// 每份文件依序經過：convert（轉檔）→ classify（分類）→ ingest（寫入知識庫）→ done。
// 分類時模型認為沒有合適的知識庫，就提出「新知識庫提案」，文件停在 approval 等管理員決定。
// 每一步做完都寫回 pipeline.json，後端被關掉再啟動會從停下的地方繼續。
// 寫入知識庫時，同一個知識庫一次只處理一份（llm-wiki 的規定，後處理的要看得到先處理的頁面），不同知識庫可以同時進行。
//
// 這個檔案的內容平常放在記憶體裡、每次變動都整份寫回磁碟；不要在後端執行時手動改 pipeline.json。
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { extname } from 'node:path';
import type { Catalog, KbSummary } from './catalog.ts';
import { CatalogError } from './catalog.ts';
import { ConvertError } from './convert.ts';
import type { ConvertMode, Converter } from './convert.ts';
import { IngestError, rawPathFor } from './ingest.ts';
import type { Ingester } from './ingest.ts';
import { LlmError, extractJson } from './llm.ts';
import type { Llm } from './llm.ts';
import type { Sources } from './sources.ts';
import type { JsonStore } from './store.ts';

const PIPELINE_FILE = 'pipeline.json';
const UPDATES_FILE = 'kb-updates.json';
const UPDATES_KEPT = 200;
/** 程式碼排在文件後面處理：先有概觀與規格的頁面，程式碼的內容才有地方併進去 */
const CODE_EXTENSIONS = new Set(['.c', '.h', '.cpp', '.hpp', '.cc', '.py', '.js', '.ts', '.java', '.cs', '.go', '.rs', '.s', '.asm', '.v', '.sv', '.vhd']);
const ID_BYTES = 4;
const CONVERT_CONCURRENCY = 2;
const CLASSIFY_TEXT_BYTES = 12_000;
const CLASSIFY_ATTEMPTS = 2;
const STALE_RETRIES = 3;
const LIST_MAX = 100;
const SAMPLES_MAX = 5;
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const CONFIDENTIALITY = ['public', 'internal', 'confidential'];
const DEFAULT_CONFIDENTIALITY = 'internal';
const NO_MODEL = '還沒有設定模型端點，文件轉檔後會停在「分類」。請到「模型」分頁新增一個端點。';

export type Stage = 'convert' | 'classify' | 'approval' | 'ingest' | 'done' | 'failed' | 'skipped' | 'removed';
export type Item = {
  /** 來源代號加上文件在來源裡的位置 */
  id: string;
  sourceId: string;
  sourceName: string;
  key: string;
  revision: number;
  hash: string;
  original: string;
  mode: ConvertMode;
  stage: Stage;
  /** 失敗時是在哪一步，重試就從那一步開始 */
  failedAt?: 'convert' | 'classify' | 'ingest';
  /** 失敗或略過的原因 */
  error?: string;
  /** 轉好的文字檔（相對位置） */
  text?: string;
  assets?: string | null;
  /** 轉檔時的警告與提醒 */
  notes: string[];
  /** 分到哪個知識庫 */
  kb?: string;
  proposalId?: string;
  /** 模型分類的理由 */
  reason?: string;
  /** 寫進知識庫後，在知識庫裡的位置（raw/…） */
  raw?: string;
  pages?: { created: string[]; updated: string[] };
  /** 檢查者修正了什麼，或檢查沒做完的說明 */
  checkNotes?: string[];
  updatedAt: string;
};
/** 知識庫的一筆更新紀錄，給使用者看 */
export type KbUpdate = { at: string; source: string; summary: string; created: string[]; updated: string[] };
type UpdatesFile = { updates: Record<string, KbUpdate[]> };
export type ProposalFields = { name: string; title: string; description: string; department: string; category: string; confidentiality: string };
export type Proposal = ProposalFields & { id: string; reason: string; state: 'pending' | 'approved' | 'reassigned' | 'rejected'; createdAt: string };
type PipelineFile = { items: Record<string, Item>; proposals: Proposal[] };

export type PipelineStatus = {
  stages: Record<Stage, number>;
  /** 整條流程卡住的原因（例如沒有模型、模型連不上）；沒有卡住是 null */
  blocked: string | null;
  working: { id: string; key: string; sourceName: string; stage: Stage }[];
  proposals: (Proposal & { waiting: number; samples: string[] })[];
  failed: Pick<Item, 'id' | 'key' | 'sourceName' | 'failedAt' | 'error'>[];
  skipped: Pick<Item, 'id' | 'key' | 'sourceName' | 'error'>[];
};

export class PipelineError extends Error {
  readonly code: 'field' | 'missing';
  constructor(code: 'field' | 'missing', message: string) {
    super(message);
    this.code = code;
  }
}

type Deps = { store: JsonStore; sources: Sources; catalog: Catalog; converter: Converter; llm: Llm; ingester: Ingester; departments: () => string[]; now?: () => Date };

function readHead(abs: string, bytes: number): string {
  const buffer = Buffer.alloc(bytes);
  const fd = openSync(abs, 'r');
  try {
    const length = readSync(fd, buffer, 0, bytes, 0);
    // 截斷處可能把一個字切一半，解碼出來的替代字元拿掉
    return buffer.subarray(0, length).toString('utf8').replace(/�+$/, '');
  } finally { closeSync(fd); }
}

const str = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

export class Pipeline {
  private readonly deps: Deps;
  private readonly data: PipelineFile;
  private readonly inProgress = new Set<string>();
  private readonly pools = new Map<string, Promise<void>>();
  private blocked: string | null = null;
  /** 提案清單每變動一次加一；分類途中發現清單變了，要用新的清單重新問一次 */
  private proposalsVersion = 0;

  constructor(deps: Deps) {
    this.deps = deps;
    this.data = deps.store.read<PipelineFile>(PIPELINE_FILE, { items: {}, proposals: [] });
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private save(): void {
    this.deps.store.write(PIPELINE_FILE, this.data);
  }

  private set(item: Item, changes: Partial<Item>): void {
    Object.assign(item, changes, { updatedAt: this.now() });
    this.save();
  }

  /** 和資料來源的文件紀錄比對：新取回或內容變了的文件排進轉檔，來源刪掉的標成移除。 */
  sync(): void {
    const seen = new Set<string>();
    let changed = false;
    for (const { source, docs } of this.deps.sources.everything()) {
      for (const doc of docs) {
        const id = `${source.id}:${doc.key}`;
        seen.add(id);
        const old = this.data.items[id];
        if (doc.status === 'removed') {
          if (old && old.stage !== 'removed') { Object.assign(old, { stage: 'removed', updatedAt: this.now() }); changed = true; }
          continue;
        }
        if (doc.status !== 'waiting' || (old && old.revision === doc.revision && old.stage !== 'removed')) continue;
        // 內容更新的文件留在原本的知識庫，不用重新分類
        this.data.items[id] = {
          id, sourceId: source.id, sourceName: source.name, key: doc.key, revision: doc.revision, hash: doc.hash, original: doc.original,
          mode: source.convertMode, stage: 'convert', notes: [], ...(old?.kb ? { kb: old.kb } : {}), updatedAt: this.now(),
        };
        changed = true;
      }
    }
    for (const item of Object.values(this.data.items)) {
      if (!seen.has(item.id) && item.stage !== 'removed') { Object.assign(item, { stage: 'removed', updatedAt: this.now() }); changed = true; }
    }
    if (changed) this.save();
  }

  /** 比對一次並讓流程動起來。掃描結束、啟動、管理員做了決定之後呼叫。 */
  kick(): void {
    this.sync();
    this.startPool('convert', CONVERT_CONCURRENCY, (item) => this.convertOne(item));
    const model = this.deps.llm.current();
    if (!model) { this.blocked = NO_MODEL; return; }
    if (this.blocked === NO_MODEL) this.blocked = null;
    this.startPool('classify', model.concurrency, (item) => this.classifyOne(item));
    this.startIngest(model.concurrency);
  }

  /** 每個有文件等著寫入的知識庫開一條依序處理的佇列，同時進行的知識庫數不超過端點的上限。 */
  private startIngest(limit: number): void {
    const waiting = [...new Set(Object.values(this.data.items).filter((i) => i.stage === 'ingest' && !this.inProgress.has(i.id)).map((i) => i.kb!))].sort();
    for (const kb of waiting) {
      const running = [...this.pools.keys()].filter((k) => k.startsWith('ingest:')).length;
      if (running >= limit) return;
      if (!this.pools.has(`ingest:${kb}`)) this.pools.set(`ingest:${kb}`, this.ingestKb(kb));
    }
  }

  private async ingestKb(kb: string): Promise<void> {
    const order = (i: Item) => `${CODE_EXTENSIONS.has(extname(i.key).toLowerCase()) ? 1 : 0}${i.key}`;
    const next = () => Object.values(this.data.items).filter((i) => i.stage === 'ingest' && i.kb === kb).sort((a, b) => (order(a) < order(b) ? -1 : 1))[0];
    let stopped = false;
    for (let item = next(); item && !stopped; item = next()) {
      this.inProgress.add(item.id);
      try { await this.ingestOne(item); } catch (error) {
        if (error instanceof LlmError) {
          this.blocked = `${error.message} 文件留在原地沒有被標成失敗，排除問題後按「繼續」。`;
          stopped = true;
        } else {
          if (!(error instanceof IngestError) && !(error instanceof CatalogError)) console.error(error);
          this.set(item, { stage: 'failed', failedAt: 'ingest', error: (error as Error).message });
        }
      } finally { this.inProgress.delete(item.id); }
    }
    this.pools.delete(`ingest:${kb}`);
    if (!stopped) this.kick();
  }

  private async ingestOne(item: Item): Promise<void> {
    const root = this.deps.catalog.rootOf(item.kb!);
    const raw = rawPathFor(item.sourceId, item.key, item.text !== item.original);
    const outcome = await this.deps.ingester.ingest(root, { textAbs: this.deps.store.path(item.text!), assetsAbs: item.assets ? this.deps.store.path(item.assets) : null, raw });
    this.set(item, { stage: 'done', raw, pages: { created: outcome.created, updated: outcome.updated }, checkNotes: outcome.checkNotes });
    if (outcome.unchanged) return;
    const entry: KbUpdate = { at: this.now(), source: item.key, summary: outcome.summary, created: outcome.created, updated: outcome.updated };
    await this.deps.store.update<UpdatesFile, void>(UPDATES_FILE, { updates: {} }, (file) => ({
      value: { updates: { ...file.updates, [item.kb!]: [entry, ...(file.updates[item.kb!] ?? [])].slice(0, UPDATES_KEPT) } }, result: undefined,
    }));
  }

  /** 某個知識庫最近的更新紀錄，新的在前。 */
  updatesOf(kb: string): KbUpdate[] {
    return this.deps.store.read<UpdatesFile>(UPDATES_FILE, { updates: {} }).updates[kb] ?? [];
  }

  /** 等目前排著的工作都做完（測試與關機時用）。 */
  async whenIdle(): Promise<void> {
    while (this.pools.size > 0) await Promise.all(this.pools.values());
  }

  private startPool(stage: 'convert' | 'classify', size: number, work: (item: Item) => Promise<void>): void {
    if (this.pools.has(stage)) return;
    const next = () => Object.values(this.data.items).find((i) => i.stage === stage && !this.inProgress.has(i.id));
    if (!next()) return;
    let stop = false;
    const worker = async () => {
      for (let item = next(); item && !stop; item = next()) {
        this.inProgress.add(item.id);
        try { await work(item); } catch (error) {
          if (!(error instanceof LlmError)) {
            // 沒有預期到的錯誤：記在這份文件上，不要讓整條流程停住或一直重做同一份
            console.error(error);
            this.set(item, { stage: 'failed', failedAt: stage, error: `程式發生沒有預期到的錯誤：${(error as Error).message}` });
            continue;
          }
          // 模型端點有狀況：這一步先停下來，文件留在原地，等管理員按「繼續」或下次掃描再試
          this.blocked = `${error.message} 文件留在原地沒有被標成失敗，排除問題後按「繼續」。`;
          stop = true;
        } finally { this.inProgress.delete(item.id); }
      }
    };
    const pool = Promise.all(Array.from({ length: size }, worker)).then(() => undefined, (error) => { console.error(error); }).then(() => {
      this.pools.delete(stage);
      // 做完的文件要接著下一步；途中新進來的也要接上。沒有工作時 kick 不會再開任何東西
      if (!stop) this.kick();
    });
    this.pools.set(stage, pool);
  }

  private async convertOne(item: Item): Promise<void> {
    try {
      const { text, assets, notes } = await this.deps.converter.convert(item.original, item.key, item.hash, item.mode);
      const kbStillThere = item.kb !== undefined && this.deps.catalog.all().some((k) => k.name === item.kb);
      this.set(item, { text, assets, notes, stage: kbStillThere ? 'ingest' : 'classify' });
    } catch (error) {
      if (!(error instanceof ConvertError)) throw error;
      this.set(item, error.kind === 'unsupported' ? { stage: 'skipped', error: error.message } : { stage: 'failed', failedAt: 'convert', error: error.message });
    }
  }

  private classifyPrompt(item: Item, kbs: KbSummary[], pending: Proposal[]): string {
    const line = (id: string, k: ProposalFields) => `- ${id}｜${k.title}｜部門：${k.department || '無'}｜分類：${k.category}｜${k.description}`;
    const candidates = [...kbs.map((k) => line(`kb:${k.name}`, k)), ...pending.map((p) => line(`proposal:${p.id}`, p) + '（已提案，等待批准）')];
    const departments = this.deps.departments();
    return [
      '你負責把公司文件分到合適的知識庫。請只根據下面的資料判斷，不要猜測文件裡沒有的內容。',
      '',
      '## 現有的知識庫',
      candidates.length ? candidates.join('\n') : '（目前一個都沒有）',
      '',
      '## 要分類的文件',
      `來源：${item.sourceName}`,
      `位置：${item.key}`,
      '內容開頭：',
      '```',
      readHead(this.deps.store.path(item.text!), CLASSIFY_TEXT_BYTES),
      '```',
      '',
      '## 怎麼回答',
      '只回一個 JSON 物件，不要加其他文字。',
      '文件的主題屬於上面某一個知識庫時：',
      '{"choice": "<上面清單裡的代號，例如 kb:xxx 或 proposal:xxx>", "reason": "<一句話說明為什麼>"}',
      '上面沒有合適的知識庫時，提議建立一個新的（範圍要夠大，能容納同主題的其他文件，不要為單一文件開一個）：',
      '{"choice": "new", "reason": "<一句話說明為什麼現有的都不合適>", "new_kb": {"name": "<代號：小寫英數與連字號>", "title": "<中文名稱>", "description": "<一句話描述收什麼內容>", "department": "<部門>", "category": "<分類：小寫英數與連字號>"}}',
      departments.length ? `department 只能從這些裡面選，都不合適就填空字串：${departments.join('、')}` : 'department 不確定就填空字串。',
    ].join('\n');
  }

  private async classifyOne(item: Item): Promise<void> {
    let problem = '';
    for (let attempt = 0, stale = 0; attempt < CLASSIFY_ATTEMPTS; attempt += 1) {
      const version = this.proposalsVersion;
      const kbs = this.deps.catalog.all();
      const pending = this.data.proposals.filter((p) => p.state === 'pending');
      const answer = extractJson(await this.deps.llm.chat([{ role: 'user', content: this.classifyPrompt(item, kbs, pending) }]));
      const choice = str(answer?.choice);
      const reason = str(answer?.reason);
      if (choice.startsWith('kb:') && kbs.some((k) => k.name === choice.slice('kb:'.length))) {
        this.set(item, { stage: 'ingest', kb: choice.slice('kb:'.length), reason });
        return;
      }
      const joined = this.data.proposals.find((p) => p.state === 'pending' && `proposal:${p.id}` === choice);
      if (joined) { this.set(item, { stage: 'approval', proposalId: joined.id, reason }); return; }
      if (choice === 'new') {
        // 問的時候還沒有、現在卻多了別的提案：可能是同一個主題，用新的清單再問一次
        if (version !== this.proposalsVersion && stale < STALE_RETRIES) { stale += 1; attempt -= 1; continue; }
        const fields = this.readProposal(answer?.new_kb);
        if (typeof fields !== 'string') {
          const same = this.data.proposals.find((p) => p.state === 'pending' && p.name === fields.name);
          const proposal = same ?? { ...fields, id: randomBytes(ID_BYTES).toString('hex'), reason, state: 'pending' as const, createdAt: this.now() };
          if (!same) { this.data.proposals.push(proposal); this.proposalsVersion += 1; }
          this.set(item, { stage: 'approval', proposalId: proposal.id, reason });
          return;
        }
        problem = fields;
      } else {
        problem = answer ? `模型選了清單裡沒有的知識庫「${choice}」` : '模型的回答不是 JSON';
      }
    }
    this.set(item, { stage: 'failed', failedAt: 'classify', error: `分類沒有成功：${problem}。` });
  }

  /** 檢查模型提出的新知識庫欄位；不合格時回傳原因。 */
  private readProposal(raw: unknown): ProposalFields | string {
    if (raw === null || typeof raw !== 'object') return '模型說要建新的知識庫，但沒有給欄位';
    const r = raw as Record<string, unknown>;
    const fields = { name: str(r.name), title: str(r.title), description: str(r.description), department: str(r.department), category: str(r.category), confidentiality: DEFAULT_CONFIDENTIALITY };
    if (!SLUG_RE.test(fields.name) || !SLUG_RE.test(fields.category)) return '模型提的代號或分類不是小寫英數加連字號';
    if (!fields.title || !fields.description) return '模型提的新知識庫沒有名稱或描述';
    if (this.deps.catalog.all().some((k) => k.name === fields.name)) return `模型提的代號「${fields.name}」已經有知識庫在用`;
    const departments = this.deps.departments();
    if (fields.department && departments.length > 0 && !departments.includes(fields.department)) fields.department = '';
    return fields;
  }

  private pendingProposal(id: string): Proposal {
    const proposal = this.data.proposals.find((p) => p.id === id && p.state === 'pending');
    if (!proposal) throw new PipelineError('missing', '沒有這個提案，或已經處理過了。');
    return proposal;
  }

  private settle(proposal: Proposal, state: Proposal['state'], changes: Partial<Item>): void {
    proposal.state = state;
    this.proposalsVersion += 1;
    for (const item of Object.values(this.data.items)) {
      if (item.proposalId === proposal.id && item.stage === 'approval') Object.assign(item, changes, { updatedAt: this.now() });
    }
    this.save();
    this.kick();
  }

  /** 批准提案：建立知識庫，等待中的文件往下走。管理員可以先改欄位再批准。 */
  approve(id: string, input: Record<string, unknown>, owner: string): KbSummary {
    const proposal = this.pendingProposal(id);
    const fields: ProposalFields = {
      name: str(input.name ?? proposal.name), title: str(input.title ?? proposal.title), description: str(input.description ?? proposal.description),
      department: str(input.department ?? proposal.department), category: str(input.category ?? proposal.category), confidentiality: str(input.confidentiality ?? proposal.confidentiality),
    };
    if (!CONFIDENTIALITY.includes(fields.confidentiality)) throw new PipelineError('field', `機密等級只能是 ${CONFIDENTIALITY.join('、')} 其中之一。`);
    const kb = this.deps.catalog.create({ ...fields, owner });
    Object.assign(proposal, fields);
    this.settle(proposal, 'approved', { stage: 'ingest', kb: kb.name });
    return kb;
  }

  /** 不建新的，把等待中的文件改放到既有的知識庫。 */
  assign(id: string, kbName: unknown): void {
    const proposal = this.pendingProposal(id);
    if (typeof kbName !== 'string' || !this.deps.catalog.all().some((k) => k.name === kbName)) throw new PipelineError('field', '請選一個既有的知識庫。');
    this.settle(proposal, 'reassigned', { stage: 'ingest', kb: kbName });
  }

  /** 不建新的，也不收這些文件。 */
  reject(id: string): void {
    this.settle(this.pendingProposal(id), 'rejected', { stage: 'skipped', error: '管理員決定不建立這個知識庫，文件沒有收進來。' });
  }

  /** 重試失敗的文件。不給 id 就是全部重試。 */
  retry(id?: string): number {
    const targets = Object.values(this.data.items).filter((i) => i.stage === 'failed' && (id === undefined || i.id === id));
    if (id !== undefined && targets.length === 0) throw new PipelineError('missing', '沒有這份失敗的文件。');
    for (const item of targets) Object.assign(item, { stage: item.failedAt ?? 'convert', updatedAt: this.now() }, { error: undefined, failedAt: undefined });
    this.save();
    this.resume();
    return targets.length;
  }

  /** 管理員排除了卡住的原因之後，讓流程繼續。 */
  resume(): void {
    this.blocked = null;
    this.kick();
  }

  /** 知識庫裡的一份來源檔，對回當初取回的原始檔；不是 pipeline 寫進去的就回傳 null。 */
  originalOf(kb: string, raw: string): { path: string; name: string } | null {
    const item = Object.values(this.data.items).find((i) => i.stage === 'done' && i.kb === kb && i.raw === raw);
    return item ? { path: this.deps.store.path(item.original), name: item.key.split('/').pop()! } : null;
  }

  items(): Item[] {
    return Object.values(this.data.items).map((i) => ({ ...i }));
  }

  status(): PipelineStatus {
    const stages: Record<Stage, number> = { convert: 0, classify: 0, approval: 0, ingest: 0, done: 0, failed: 0, skipped: 0, removed: 0 };
    const all = Object.values(this.data.items);
    for (const item of all) stages[item.stage] += 1;
    const brief = (i: Item) => ({ id: i.id, key: i.key, sourceName: i.sourceName, failedAt: i.failedAt, error: i.error });
    return {
      stages,
      blocked: this.blocked ?? (stages.classify > 0 && !this.deps.llm.current() ? NO_MODEL : null),
      working: all.filter((i) => this.inProgress.has(i.id)).map((i) => ({ id: i.id, key: i.key, sourceName: i.sourceName, stage: i.stage })),
      proposals: this.data.proposals.filter((p) => p.state === 'pending').map((p) => {
        const waiting = all.filter((i) => i.proposalId === p.id && i.stage === 'approval');
        return { ...p, waiting: waiting.length, samples: waiting.slice(0, SAMPLES_MAX).map((i) => i.key) };
      }),
      failed: all.filter((i) => i.stage === 'failed').slice(0, LIST_MAX).map(brief),
      skipped: all.filter((i) => i.stage === 'skipped').slice(0, LIST_MAX).map(brief),
    };
  }
}
