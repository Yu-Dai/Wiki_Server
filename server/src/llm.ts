// 呼叫模型端點（OpenAI 相容的 chat completions）。
// 每個端點同時送出的請求數不超過管理員設定的上限；暫時性的錯誤會自動重試幾次。
import type { ModelConnection, Models } from './models.ts';

const REQUEST_TIMEOUT_MS = 5 * 60_000;
const RETRY_DELAYS_MS = [2_000, 8_000];
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const ERROR_BODY_CHARS = 300;

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export class LlmError extends Error {}

/** 從模型的回答裡取出 JSON 物件。模型常在前後加說明或用程式碼區塊包起來，所以取第一個 { 到最後一個 }。 */
export function extractJson(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value: unknown = JSON.parse(text.slice(start, end + 1));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch { return null; }
}

export class Llm {
  private readonly models: Models;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly busy = new Map<string, number>();
  private readonly waiting = new Map<string, (() => void)[]>();

  constructor(models: Models, fetchImpl: typeof fetch = fetch, sleep = (ms: number) => new Promise<void>((r) => { setTimeout(r, ms); })) {
    this.models = models;
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
  }

  /** 目前用哪個端點；管理員還沒設定時是 null。 */
  current(): ModelConnection | null {
    return this.models.connection();
  }

  /** 送出對話，回傳模型回答的文字。 */
  async chat(messages: ChatMessage[]): Promise<string> {
    const model = this.current();
    if (!model) throw new LlmError('還沒有設定模型端點。');
    await this.acquire(model);
    try {
      for (let attempt = 0; ; attempt += 1) {
        const result = await this.once(model, messages);
        if ('text' in result) return result.text;
        if (!result.retry || attempt >= RETRY_DELAYS_MS.length) throw new LlmError(result.error);
        await this.sleep(RETRY_DELAYS_MS[attempt]!);
      }
    } finally {
      this.release(model);
    }
  }

  private async once(model: ModelConnection, messages: ChatMessage[]): Promise<{ text: string } | { error: string; retry: boolean }> {
    let response: Response;
    let body: string;
    try {
      response = await this.fetchImpl(model.url, {
        method: 'POST', headers: model.headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({ model: model.model, messages, temperature: 0 }),
      });
      body = await response.text();
    } catch (error) {
      const e = error as Error & { cause?: { code?: string } };
      return { error: `連不上模型端點「${model.name}」：${e.name === 'TimeoutError' ? '等太久沒有回應' : e.cause?.code ?? e.message}`, retry: true };
    }
    if (!response.ok) return { error: `模型端點「${model.name}」回報錯誤（HTTP ${response.status}）：${body.slice(0, ERROR_BODY_CHARS)}`, retry: RETRYABLE_STATUS.has(response.status) };
    try {
      const content = (JSON.parse(body) as { choices: { message: { content: unknown } }[] }).choices[0]!.message.content;
      if (typeof content === 'string' && content.trim()) return { text: content };
    } catch { /* 下面一起處理 */ }
    return { error: `模型端點「${model.name}」的回應裡沒有文字內容。`, retry: false };
  }

  private async acquire(model: ModelConnection): Promise<void> {
    if ((this.busy.get(model.id) ?? 0) >= model.concurrency) {
      await new Promise<void>((resolve) => { this.waiting.set(model.id, [...(this.waiting.get(model.id) ?? []), resolve]); });
      return; // 名額由 release 直接轉交，不用再加一次
    }
    this.busy.set(model.id, (this.busy.get(model.id) ?? 0) + 1);
  }

  private release(model: ModelConnection): void {
    const next = this.waiting.get(model.id)?.shift();
    if (next) next(); else this.busy.set(model.id, (this.busy.get(model.id) ?? 1) - 1);
  }
}
