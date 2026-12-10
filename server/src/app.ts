// HTTP 介面：/api/* 是 JSON API，其餘路徑提供前端的靜態檔。
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { AccountError, Accounts } from './accounts.ts';
import type { PublicUser } from './accounts.ts';
import { Catalog, CatalogError } from './catalog.ts';
import { ChatError, Chats } from './chats.ts';
import { Library, LibraryError } from './library.ts';
import { ModelError, Models } from './models.ts';
import { Pipeline, PipelineError } from './pipeline.ts';
import { SourceError, Sources } from './sources.ts';
import { StoreError } from './store.ts';

const COOKIE_NAME = 'wiki_login';
const COOKIE_MAX_AGE_SEC = 30 * 86_400;
const BEARER_PREFIX = 'Bearer ';
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_ERROR = 500;
const HTTP_CREATED = 201;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const ACCOUNT_ERROR_STATUS: Record<string, number> = { login: HTTP_UNAUTHORIZED, pending: HTTP_FORBIDDEN, rejected: HTTP_FORBIDDEN, taken: HTTP_CONFLICT, missing: HTTP_NOT_FOUND, state: HTTP_CONFLICT };

export type Services = { accounts: Accounts; catalog: Catalog; library: Library; chats: Chats; models: Models; sources: Sources; pipeline: Pipeline; webDir: string };
type Env = { Variables: { user: PublicUser; token: string } };

const errorBody = (code: string, message: string) => ({ error: { code, message } });

function tokenOf(request: Request): string | undefined {
  const auth = request.headers.get('authorization');
  if (auth?.startsWith(BEARER_PREFIX)) return auth.slice(BEARER_PREFIX.length).trim();
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === COOKIE_NAME) return part.slice(eq + 1).trim();
  }
  return undefined;
}

const cookie = (value: string, maxAge: number) => `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  // 只收 JSON：瀏覽器的表單送不出這種請求，別的網站沒辦法借使用者的登入狀態來呼叫
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    throw new AccountError('field', '請求的 Content-Type 必須是 application/json。');
  }
  const body = await request.json().catch(() => null);
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new AccountError('field', '請求內容必須是 JSON 物件。');
  return body as Record<string, unknown>;
}

export function createApp({ accounts, catalog, library, chats, models, sources, pipeline, webDir }: Services) {
  const app = new Hono<Env>();
  const webRoot = resolve(webDir);

  app.onError((error, c) => {
    if (error instanceof AccountError) return c.json(errorBody(error.code, error.message), (ACCOUNT_ERROR_STATUS[error.code] ?? HTTP_BAD_REQUEST) as 400);
    if (error instanceof CatalogError) return c.json(errorBody(error.code, error.message), (error.code === 'missing' ? HTTP_NOT_FOUND : HTTP_BAD_REQUEST) as 400);
    if (error instanceof ChatError) return c.json(errorBody(error.code, error.message), ({ missing: HTTP_NOT_FOUND, busy: HTTP_CONFLICT, field: HTTP_BAD_REQUEST }[error.code]) as 400);
    if (error instanceof LibraryError) return c.json(errorBody('library', error.message), HTTP_BAD_REQUEST);
    if (error instanceof ModelError) return c.json(errorBody(error.code, error.message), (error.code === 'missing' ? HTTP_NOT_FOUND : HTTP_BAD_REQUEST) as 400);
    if (error instanceof PipelineError) return c.json(errorBody(error.code, error.message), (error.code === 'missing' ? HTTP_NOT_FOUND : HTTP_BAD_REQUEST) as 400);
    if (error instanceof SourceError) return c.json(errorBody(error.code, error.message), ({ missing: HTTP_NOT_FOUND, busy: HTTP_CONFLICT, field: HTTP_BAD_REQUEST }[error.code]) as 400);
    if (error instanceof StoreError) return c.json(errorBody('store', error.message), HTTP_ERROR);
    console.error(error);
    return c.json(errorBody('internal', '伺服器發生沒有預期到的錯誤，細節已記在伺服器的紀錄裡。'), HTTP_ERROR);
  });

  // ---- 不用登入 ----
  app.get('/api/status', (c) => c.json({ needsFirstAdmin: accounts.isEmpty(), departments: accounts.departments() }));
  app.post('/api/register', async (c) => c.json({ user: await accounts.register(await jsonBody(c.req.raw)) }, HTTP_CREATED));
  app.post('/api/login', async (c) => {
    const body = await jsonBody(c.req.raw);
    const { token, user } = await accounts.login(body.account, body.password);
    c.header('Set-Cookie', cookie(token, COOKIE_MAX_AGE_SEC));
    return c.json({ user, token });
  });

  // ---- 需要登入 ----
  app.use('/api/*', async (c, next) => {
    const token = tokenOf(c.req.raw);
    const user = accounts.authenticate(token);
    if (!user || !token) return c.json(errorBody('unauthenticated', '請先登入。'), HTTP_UNAUTHORIZED);
    c.set('user', user);
    c.set('token', token);
    await next();
  });
  app.get('/api/me', (c) => c.json({ user: c.get('user') }));
  app.post('/api/logout', async (c) => {
    await accounts.logout(c.get('token'));
    c.header('Set-Cookie', cookie('', 0));
    return c.json({ ok: true });
  });
  app.get('/api/kbs', (c) => c.json({ kbs: catalog.listFor(c.get('user')) }));
  app.get('/api/kbs/:name', (c) => {
    const kb = catalog.detailFor(c.get('user'), c.req.param('name'));
    return kb ? c.json({ kb: { ...kb, updates: pipeline.updatesOf(kb.name) } }) : c.json(errorBody('missing', '沒有這個知識庫，或你沒有權限查看。'), HTTP_NOT_FOUND);
  });
  const visibleTo = (user: PublicUser) => new Set(catalog.listFor(user).map((k) => k.name));
  app.get('/api/library', (c) => c.json({ items: library.get(c.get('user').account, visibleTo(c.get('user'))) }));
  app.put('/api/library', async (c) => {
    const body = await jsonBody(c.req.raw);
    return c.json({ items: await library.put(c.get('user').account, body.items, visibleTo(c.get('user'))) });
  });

  // ---- 對話 ----
  /** 這個人現在會被查詢的知識庫：加入了、開著、而且還看得到的。 */
  const enabledKbs = (user: PublicUser) => library.get(user.account, visibleTo(user))
    .flatMap((item) => (item.type === 'kb' ? [item] : item.items))
    .filter((entry) => entry.on)
    .map((entry) => ({ name: entry.id, root: catalog.rootOf(entry.id) }));
  app.get('/api/chats', (c) => c.json({ chats: chats.list(c.get('user').account) }));
  app.post('/api/chats/ask', async (c) => {
    const body = await jsonBody(c.req.raw);
    return c.json({ chat: chats.ask(c.get('user').account, typeof body.chat === 'string' ? body.chat : undefined, body.question, enabledKbs(c.get('user'))) }, HTTP_CREATED);
  });
  app.get('/api/chats/:id', (c) => c.json({ chat: chats.get(c.get('user').account, c.req.param('id')) }));
  app.delete('/api/chats/:id', (c) => { chats.remove(c.get('user').account, c.req.param('id')); return c.json({ ok: true }); });

  // 回答引用的原始檔。路徑是 /api/files/<知識庫代號>/raw/…，看得到這個知識庫的人才能下載。
  app.get('/api/files/:kb/*', (c) => {
    const kb = c.req.param('kb');
    const raw = decodeURIComponent(new URL(c.req.url).pathname).slice(`/api/files/${kb}/`.length);
    const found = visibleTo(c.get('user')).has(kb) ? pipeline.originalOf(kb, raw) : null;
    if (!found || !existsSync(found.path)) return c.json(errorBody('missing', '沒有這個檔案，或你沒有權限下載。'), HTTP_NOT_FOUND);
    return c.body(Readable.toWeb(createReadStream(found.path)) as ReadableStream, 200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(statSync(found.path).size),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(found.name)}`,
    });
  });

  // ---- 管理員 ----
  app.use('/api/admin/*', async (c, next) => {
    if (c.get('user').role !== 'admin') return c.json(errorBody('forbidden', '這個功能只有管理員可以使用。'), HTTP_FORBIDDEN);
    await next();
  });
  app.get('/api/admin/users', (c) => c.json({ users: accounts.list() }));
  app.post('/api/admin/users/:account/:decision', async (c) => {
    const decision = c.req.param('decision');
    if (decision !== 'approve' && decision !== 'reject') return c.json(errorBody('missing', '只能是 approve 或 reject。'), HTTP_NOT_FOUND);
    return c.json({ user: await accounts.review(c.req.param('account'), decision) });
  });
  app.put('/api/admin/departments', async (c) => c.json({ departments: await accounts.setDepartments((await jsonBody(c.req.raw)).departments) }));
  app.get('/api/admin/kbs', (c) => c.json({
    kbs: catalog.listFor(c.get('user')).map((kb) => ({ ...kb, access: catalog.accessOf(kb.name) })),
    problems: catalog.problems,
  }));
  app.put('/api/admin/kbs/:name/access', async (c) => c.json({ access: await catalog.setAccess(c.req.param('name'), await jsonBody(c.req.raw)) }));

  app.get('/api/admin/models', (c) => c.json({ models: models.list() }));
  app.post('/api/admin/models', async (c) => c.json({ model: await models.save(await jsonBody(c.req.raw)) }, HTTP_CREATED));
  app.put('/api/admin/models/:id', async (c) => c.json({ model: await models.save(await jsonBody(c.req.raw), c.req.param('id')) }));
  app.delete('/api/admin/models/:id', async (c) => { await models.remove(c.req.param('id')); return c.json({ ok: true }); });
  app.post('/api/admin/models/:id/test', async (c) => c.json({ result: await models.test(c.req.param('id')) }));

  app.get('/api/admin/sources', (c) => c.json({ sources: sources.list() }));
  app.post('/api/admin/sources', async (c) => c.json({ source: await sources.save(await jsonBody(c.req.raw)) }, HTTP_CREATED));
  app.put('/api/admin/sources/:id', async (c) => c.json({ source: await sources.save(await jsonBody(c.req.raw), c.req.param('id')) }));
  app.delete('/api/admin/sources/:id', async (c) => { await sources.remove(c.req.param('id')); return c.json({ ok: true }); });
  app.post('/api/admin/sources/:id/scan', async (c) => c.json({ run: await sources.scan(c.req.param('id')) }, HTTP_CREATED));
  app.get('/api/admin/sources/:id/docs', (c) => c.json(sources.docs(c.req.param('id'), {
    status: c.req.query('status'), offset: Number(c.req.query('offset') ?? 0) || 0, limit: Number(c.req.query('limit') ?? 0) || undefined,
  })));
  app.get('/api/admin/runs', (c) => c.json({ runs: sources.runs() }));

  app.get('/api/admin/pipeline', (c) => c.json({ pipeline: pipeline.status() }));
  app.post('/api/admin/pipeline/resume', (c) => { pipeline.resume(); return c.json({ ok: true }); });
  app.post('/api/admin/pipeline/retry', async (c) => {
    const id = (await jsonBody(c.req.raw)).id;
    return c.json({ retried: pipeline.retry(typeof id === 'string' ? id : undefined) });
  });
  app.post('/api/admin/pipeline/proposals/:id/approve', async (c) => c.json({ kb: pipeline.approve(c.req.param('id'), await jsonBody(c.req.raw), c.get('user').account) }, HTTP_CREATED));
  app.post('/api/admin/pipeline/proposals/:id/assign', async (c) => { pipeline.assign(c.req.param('id'), (await jsonBody(c.req.raw)).kb); return c.json({ ok: true }); });
  app.post('/api/admin/pipeline/proposals/:id/reject', (c) => { pipeline.reject(c.req.param('id')); return c.json({ ok: true }); });

  app.all('/api/*', (c) => c.json(errorBody('missing', '沒有這個 API。'), HTTP_NOT_FOUND));

  // ---- 前端靜態檔 ----
  app.get('*', (c) => {
    const rel = decodeURIComponent(new URL(c.req.url).pathname).replace(/^\/+/, '') || 'index.html';
    const abs = resolve(webRoot, rel);
    if (abs !== webRoot && !abs.startsWith(webRoot + sep)) return c.text('Not found', HTTP_NOT_FOUND);
    if (!existsSync(abs) || !statSync(abs).isFile()) return c.text('Not found', HTTP_NOT_FOUND);
    return c.body(readFileSync(abs), 200, { 'Content-Type': MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
  });

  return app;
}
