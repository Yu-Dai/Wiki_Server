// 模型端點設定：管理員在前端填的 LLM 連線資訊（OpenAI 相容介面）。
// 金鑰存在資料夾的 models.json，不會回傳給前端。
import { randomBytes } from 'node:crypto';
import type { JsonStore } from './store.ts';

const MODELS_FILE = 'models.json';
const ID_BYTES = 6;
const NAME_MAX = 60;
const TEXT_MAX = 300;
const KEY_MAX = 2000;
const CONCURRENCY_MIN = 1;
const CONCURRENCY_MAX = 32;
const CONCURRENCY_DEFAULT = 2;
const TEST_TIMEOUT_MS = 20_000;
const ERROR_BODY_CHARS = 200;
const DEFAULT_KEY_HEADER = 'Authorization';
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;

export class ModelError extends Error {
  readonly code: 'field' | 'missing';
  constructor(code: 'field' | 'missing', message: string) {
    super(message);
    this.code = code;
  }
}

type Model = {
  id: string;
  name: string;
  /** OpenAI 相容端點的根網址，例如 http://host:8000/v1 */
  baseUrl: string;
  /** 送給端點的模型名稱 */
  model: string;
  apiKey: string;
  /** 金鑰放在哪個標頭。Authorization 會自動加上 Bearer；其他標頭直接放金鑰 */
  apiKeyHeader: string;
  /** 這個端點同時能接幾個請求 */
  concurrency: number;
  createdAt: string;
};
export type PublicModel = Omit<Model, 'apiKey'> & { hasKey: boolean };
export type ModelTestResult = { ok: boolean; message: string; ms: number };
/** 呼叫端點需要的東西；只在後端內部傳遞，不能回給前端 */
export type ModelConnection = { id: string; name: string; url: string; model: string; headers: Record<string, string>; concurrency: number };
type ModelsFile = { models: Model[] };

const EMPTY: ModelsFile = { models: [] };
const toPublic = ({ apiKey, ...rest }: Model): PublicModel => ({ ...rest, hasKey: apiKey !== '' });

function text(value: unknown, label: string, max: number, required = true): string {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw new ModelError('field', `${label}必須是文字。`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new ModelError('field', `${label}必填。`);
  if (trimmed.length > max) throw new ModelError('field', `${label}最多 ${max} 個字。`);
  return trimmed;
}

function checkBaseUrl(value: unknown): string {
  const raw = text(value, '端點網址', TEXT_MAX).replace(/\/+$/, '');
  let url: URL;
  try { url = new URL(raw); } catch { throw new ModelError('field', '端點網址要是完整的網址，例如 http://10.0.0.5:8000/v1。'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ModelError('field', '端點網址要用 http 或 https 開頭。');
  return raw;
}

export class Models {
  private readonly store: JsonStore;
  private readonly fetchImpl: typeof fetch;

  constructor(store: JsonStore, fetchImpl: typeof fetch = fetch) {
    this.store = store;
    this.fetchImpl = fetchImpl;
  }

  list(): PublicModel[] {
    return this.store.read(MODELS_FILE, EMPTY).models.map(toPublic);
  }

  /** 新增（不給 id）或修改。修改時金鑰留空代表沿用原本的金鑰。 */
  save(input: Record<string, unknown>, id?: string): Promise<PublicModel> {
    const name = text(input.name, '名稱', NAME_MAX);
    const baseUrl = checkBaseUrl(input.baseUrl);
    const model = text(input.model, '模型名稱', TEXT_MAX);
    const apiKey = text(input.apiKey, '金鑰', KEY_MAX, false);
    const apiKeyHeader = text(input.apiKeyHeader, '金鑰標頭', TEXT_MAX, false) || DEFAULT_KEY_HEADER;
    if (!HEADER_NAME_RE.test(apiKeyHeader)) throw new ModelError('field', '金鑰標頭只能用英文字母、數字與連字號。');
    const concurrency = input.concurrency === undefined || input.concurrency === '' ? CONCURRENCY_DEFAULT : Number(input.concurrency);
    if (!Number.isInteger(concurrency) || concurrency < CONCURRENCY_MIN || concurrency > CONCURRENCY_MAX) {
      throw new ModelError('field', `同時請求數要是 ${CONCURRENCY_MIN} 到 ${CONCURRENCY_MAX} 的整數。`);
    }
    return this.store.update<ModelsFile, PublicModel>(MODELS_FILE, EMPTY, (file) => {
      if (file.models.some((m) => m.id !== id && m.name === name)) throw new ModelError('field', `已經有一個叫「${name}」的模型端點。`);
      if (id === undefined) {
        const created: Model = { id: randomBytes(ID_BYTES).toString('hex'), name, baseUrl, model, apiKey, apiKeyHeader, concurrency, createdAt: new Date().toISOString() };
        return { value: { models: [...file.models, created] }, result: toPublic(created) };
      }
      const old = file.models.find((m) => m.id === id);
      if (!old) throw new ModelError('missing', '沒有這個模型端點。');
      const updated: Model = { ...old, name, baseUrl, model, apiKey: apiKey || old.apiKey, apiKeyHeader, concurrency };
      return { value: { models: file.models.map((m) => (m.id === id ? updated : m)) }, result: toPublic(updated) };
    });
  }

  remove(id: string): Promise<void> {
    return this.store.update<ModelsFile, void>(MODELS_FILE, EMPTY, (file) => {
      if (!file.models.some((m) => m.id === id)) throw new ModelError('missing', '沒有這個模型端點。');
      return { value: { models: file.models.filter((m) => m.id !== id) }, result: undefined };
    });
  }

  /** 取得呼叫端點用的連線資訊。不給 id 時用清單裡的第一個；一個都沒有時回傳 null。 */
  connection(id?: string): ModelConnection | null {
    const all = this.store.read(MODELS_FILE, EMPTY).models;
    const model = id === undefined ? all[0] : all.find((m) => m.id === id);
    if (!model) return null;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (model.apiKey) headers[model.apiKeyHeader] = model.apiKeyHeader.toLowerCase() === 'authorization' ? `Bearer ${model.apiKey}` : model.apiKey;
    return { id: model.id, name: model.name, url: `${model.baseUrl}/chat/completions`, model: model.model, headers, concurrency: model.concurrency };
  }

  /** 送一個最小的請求，確認網址、金鑰、模型名稱都對。 */
  async test(id: string): Promise<ModelTestResult> {
    const model = this.connection(id);
    if (!model) throw new ModelError('missing', '沒有這個模型端點。');
    const started = Date.now();
    const done = (ok: boolean, message: string): ModelTestResult => ({ ok, message, ms: Date.now() - started });
    try {
      const response = await this.fetchImpl(model.url, {
        method: 'POST', headers: model.headers, signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
        body: JSON.stringify({ model: model.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
      });
      const body = await response.text();
      if (!response.ok) {
        const reason = response.status === 401 || response.status === 403 ? '金鑰沒有被接受' : response.status === 404 ? '網址或模型名稱不對' : '端點回報錯誤';
        return done(false, `${reason}（HTTP ${response.status}）：${body.slice(0, ERROR_BODY_CHARS)}`);
      }
      let parsed: { choices?: unknown } | null = null;
      try { parsed = JSON.parse(body) as { choices?: unknown }; } catch { /* 下面一起處理 */ }
      if (!parsed || !Array.isArray(parsed.choices)) return done(false, '有回應，但不是 OpenAI 相容的格式。請確認網址有沒有包含 /v1 這一段。');
      return done(true, '連線成功，模型有回應。');
    } catch (error) {
      const e = error as Error & { cause?: { code?: string } };
      if (e.name === 'TimeoutError') return done(false, `等了 ${TEST_TIMEOUT_MS / 1000} 秒沒有回應。`);
      return done(false, `連不上端點：${e.cause?.code ?? e.message}`);
    }
  }
}
