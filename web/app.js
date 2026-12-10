/* 前端：登入、探索、我的知識庫、對話、管理（帳號、知識庫可見範圍、資料來源、掃描進度、模型端點）已接上後端 API。 */
(() => {
  const main = document.getElementById('main');
  const layer = document.getElementById('layer');
  const nav = document.getElementById('nav');
  const state = {
    me: null, status: null, authMode: 'login', authError: '', authNote: '',
    view: 'market', dept: 'all', q: '', adminTab: 'pipeline', sheet: null,
    kbs: [], mine: [], users: [], adminKbs: [], problems: [], sources: [], runs: [], models: [], modelTests: {}, pipeline: null,
    chats: [], chat: null, draft: '',
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ic = (name) => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const kbOf = (id) => state.kbs.find((k) => k.name === id);
  const deptLabel = (d) => d || '沒有填部門';
  const levelLabel = (l) => ({ public: '公開', internal: '內部', confidential: '機密' }[l] ?? l);
  const day = (iso) => (iso ? iso.slice(0, 10) : '');
  const SCAN_REFRESH_MS = 1500;
  const two = (n) => String(n).padStart(2, '0');
  /** 本地時間的「月/日 時:分」。 */
  const when = (iso) => { if (!iso) return '還沒有'; const d = new Date(iso); return `${two(d.getMonth() + 1)}/${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`; };
  const every = (minutes) => (minutes === 0 ? '只手動掃描' : minutes % 1440 === 0 ? `每 ${minutes / 1440} 天` : minutes % 60 === 0 ? `每 ${minutes / 60} 小時` : `每 ${minutes} 分鐘`);
  const appIcon = (kb, cls = '') => `<span class="app-icon ${cls}" style="--tone:${esc(kb.tone)}" aria-hidden="true"><svg><use href="#g-${esc(kb.glyph)}"/></svg></span>`;
  const sw = (act, arg, on, label) => `<label class="sw"><input class="sw-in" type="checkbox" data-change="${act}" data-arg="${esc(arg)}" ${on ? 'checked' : ''} aria-label="${esc(label)}"><span class="sw-track"></span></label>`;

  /* ---------- 與後端溝通 ---------- */
  async function api(method, path, body) {
    const res = await fetch(path, {
      method, credentials: 'same-origin',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (res.ok) return data;
    const error = new Error(data?.error?.message ?? `伺服器回應 ${res.status}，請稍後再試。`);
    error.status = res.status;
    throw error;
  }
  /** 執行一個動作；失敗時用通知說明。登入失效時回到登入畫面。 */
  async function run(fn) {
    try { return await fn(); } catch (e) {
      if (e.status === 401 && state.me) { state.me = null; state.authNote = '登入已經過期，請重新登入。'; await loadStatus(); render(); return undefined; }
      toast(e.message);
      return undefined;
    }
  }
  async function loadStatus() { state.status = await api('GET', '/api/status'); if (state.status.needsFirstAdmin) state.authMode = 'register'; }
  async function loadData() {
    const [kbs, lib, chats] = await Promise.all([api('GET', '/api/kbs'), api('GET', '/api/library'), api('GET', '/api/chats')]);
    state.kbs = kbs.kbs; state.mine = lib.items; state.chats = chats.chats; state.chat = null; state.draft = '';
    if (state.me.role === 'admin') await loadAdmin();
  }
  async function loadAdmin() {
    const [users, kbs, status, models] = await Promise.all([api('GET', '/api/admin/users'), api('GET', '/api/admin/kbs'), api('GET', '/api/status'), api('GET', '/api/admin/models')]);
    state.users = users.users; state.adminKbs = kbs.kbs; state.problems = kbs.problems; state.status = status; state.models = models.models;
    await loadScans();
  }
  async function loadScans() {
    const [sources, runs, pipeline] = await Promise.all([api('GET', '/api/admin/sources'), api('GET', '/api/admin/runs'), api('GET', '/api/admin/pipeline')]);
    state.sources = sources.sources; state.runs = runs.runs; state.pipeline = pipeline.pipeline;
    watchScans();
  }
  /** 有掃描在進行、而且管理員正看著相關分頁時，每隔一小段時間更新一次數字。 */
  let scanTimer;
  function watchScans() {
    clearTimeout(scanTimer);
    if (!state.runs.some((r) => r.state === 'running') && !state.pipeline.working.length) return;
    scanTimer = setTimeout(async () => {
      if (!state.me || state.me.role !== 'admin') return;
      await run(loadScans);
      if (state.view === 'admin' && ['pipeline', 'sources'].includes(state.adminTab) && !state.sheet) render();
    }, SCAN_REFRESH_MS);
  }
  const saveMine = () => run(async () => { state.mine = (await api('PUT', '/api/library', { items: state.mine })).items; });

  /* ---------- 我的知識庫的資料操作 ---------- */
  const flatMine = () => state.mine.flatMap((m) => (m.type === 'kb' ? [m] : m.items));
  const entryOf = (id) => flatMine().find((e) => e.id === id);
  const groupOf = (id) => state.mine.find((m) => m.type === 'group' && m.items.some((e) => e.id === id));
  function takeOut(id) {
    const g = groupOf(id);
    if (g) {
      const e = g.items.splice(g.items.findIndex((x) => x.id === id), 1)[0];
      if (g.items.length === 0) state.mine.splice(state.mine.indexOf(g), 1);
      return e;
    }
    const i = state.mine.findIndex((m) => m.type === 'kb' && m.id === id);
    return i < 0 ? null : state.mine.splice(i, 1)[0];
  }
  const enabledCount = () => flatMine().filter((e) => e.on).length;

  /* ---------- 登入與註冊 ---------- */
  function viewAuth() {
    const register = state.authMode === 'register';
    const first = state.status?.needsFirstAdmin;
    const depts = state.status?.departments ?? [];
    const deptField = depts.length
      ? `<div><div class="muted" style="font-size:13px;margin-bottom:6px">部門</div><div class="choice" id="dept-choice">${depts.map((d, i) =>
        `<button type="button" data-act="pick-dept" data-arg="${esc(d)}" aria-pressed="${i === 0}">${esc(d)}</button>`).join('')}</div></div>`
      : '<label>部門<input name="department" placeholder="例如：韌體開發部" autocomplete="organization"></label>';
    return `<div class="auth"><form class="auth-card glass" id="auth-form" novalidate>
      <span class="logo-chip"><img src="assets/logo.png" alt="SAM"></span>
      <h1>${register ? (first ? '建立管理員帳號' : '申請帳號') : '登入知識庫'}</h1>
      <p>${register ? (first ? '這是第一個帳號，會直接成為管理員。' : '送出後要等管理員核准才能登入。') : '用你的帳號登入，查詢各部門整理好的知識。'}</p>
      <div class="form">
        ${state.authNote ? `<div class="form-note" role="status">${esc(state.authNote)}</div>` : ''}
        ${state.authError ? `<div class="form-error" role="alert">${esc(state.authError)}</div>` : ''}
        <label>帳號<input name="account" autocomplete="username" autocapitalize="none" spellcheck="false"></label>
        ${register ? `<label>姓名<input name="name" autocomplete="name"></label>${deptField}` : ''}
        <label>密碼<input name="password" type="password" autocomplete="${register ? 'new-password' : 'current-password'}"></label>
        <button class="btn primary" type="submit">${register ? (first ? '建立並登入' : '送出申請') : '登入'}</button>
      </div>
      ${first ? '' : `<p class="auth-switch">${register ? '已經有帳號？' : '還沒有帳號？'}
        <button type="button" data-act="auth-mode" data-arg="${register ? 'login' : 'register'}">${register ? '回到登入' : '申請帳號'}</button></p>`}
    </form></div>`;
  }
  async function submitAuth(form) {
    const f = Object.fromEntries(new FormData(form));
    const picked = form.querySelector('#dept-choice [aria-pressed="true"]');
    if (picked) f.department = picked.dataset.arg;
    state.authError = ''; state.authNote = '';
    try {
      if (state.authMode === 'register') {
        const first = state.status.needsFirstAdmin;
        await api('POST', '/api/register', f);
        if (!first) { state.authMode = 'login'; state.authNote = '申請已送出。管理員核准後，就可以用這組帳號密碼登入。'; await loadStatus(); return render(); }
      }
      state.me = (await api('POST', '/api/login', { account: f.account, password: f.password })).user;
      await loadData();
      state.view = state.mine.length ? 'chat' : 'market';
    } catch (e) { state.authError = e.message; }
    render();
  }

  /* ---------- 對話 ---------- */
  const CHAT_REFRESH_MS = 1000;
  const isWorking = () => state.chat?.messages.at(-1)?.status === 'working';
  const fileUrl = (f) => `/api/files/${encodeURIComponent(f.kb)}/${f.raw.split('/').map(encodeURIComponent).join('/')}`;
  /** 回答的文字：跳脫後只認程式碼區塊、行內程式碼、粗體、標題，以及頁面引用（換成編號）。 */
  function answerHtml(m) {
    const cite = (all, kb, page) => { const n = (m.refs ?? []).findIndex((r) => r.kb === kb && r.page === page); return n < 0 ? '' : `<sup class="cite-n">${n + 1}</sup>`; };
    const inline = (t) => t.replace(/`([^`\n]+)`/g, '<code>$1</code>').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/^#{1,6} +(.+)\n*/gm, '<b class="h">$1</b>').replace(/\[\[([^:\]\n]+):([^\]\n]+)\]\]/g, cite);
    return esc(m.text).split(/```[^\n]*\n([\s\S]*?)```/g).map((part, i) => (i % 2 ? `<pre class="code">${part.replace(/\n$/, '')}</pre>` : inline(part.replace(/\n{3,}/g, '\n\n').replace(i ? /^\n+|\n+$/g : /\n+$/g, '')))).join('');
  }
  function message(m) {
    if (m.role === 'user') return `<div class="msg user">${esc(m.text)}</div>`;
    if (m.status === 'working') return `<div class="msg ai"><div class="thinking"><i></i>${esc(m.steps.at(-1) ?? '正在查詢知識庫')}</div></div>`;
    if (m.status === 'failed') return `<div class="msg ai"><div class="form-error" role="alert">${esc(m.text)}</div></div>`;
    const pages = (m.refs ?? []).map((r, i) => `<button class="page-chip" data-act="kb" data-arg="${esc(r.kb)}">${kbOf(r.kb) ? appIcon(kbOf(r.kb)) : ''}<span class="cite-n">${i + 1}</span>${esc(r.title)}</button>`).join('');
    const files = (m.files ?? []).map((f) => `<div class="file glass"><span class="file-ic">${ic('file')}</span>
      <div><b>${esc(f.name)}</b><span>${esc(kbOf(f.kb)?.title ?? f.kb)}</span></div>
      <a class="btn small" href="${esc(fileUrl(f))}" download="${esc(f.name)}">${ic('down')}下載原檔</a></div>`).join('');
    return `<div class="msg ai">${answerHtml(m)}${pages || files ? `<div class="cites">
      ${pages ? `<h4>依據的知識頁</h4><div class="cite-row">${pages}</div>` : ''}
      ${files ? `<h4>原始文件</h4><div class="cite-row">${files}</div>` : ''}</div>` : ''}</div>`;
  }
  const messagesHtml = () => state.chat.messages.map(message).join('');
  function composer() {
    const on = flatMine().filter((e) => e.on).map((e) => kbOf(e.id)).filter(Boolean);
    return `<div class="composer glass">
      <textarea id="ask" rows="2" placeholder="問任何問題，我會到你啟用的知識庫裡找答案" aria-label="輸入問題">${esc(state.draft)}</textarea>
      <div class="composer-foot"><button class="scope" data-act="go" data-arg="mine"><span class="stack">${on.slice(0, 5).map((k) => appIcon(k)).join('')}</span>${on.length ? `會查詢 ${on.length} 個知識庫` : '還沒有啟用任何知識庫，先去加入'}</button>
        <button class="send" id="send" data-act="send" aria-label="送出問題" ${isWorking() ? 'disabled' : ''}>${ic('up')}</button></div></div>`;
  }
  function sessionList() {
    return state.chats.map((c) => `<div class="sess" aria-current="${c.id === state.chat?.id}">
      <button class="sess-open" data-act="session" data-arg="${c.id}"><b>${esc(c.title)}</b><span>${when(c.updatedAt)}</span></button>
      <button class="sess-del" data-act="del-session" data-arg="${c.id}" aria-label="刪除對話：${esc(c.title)}">${ic('trash')}</button></div>`).join('')
      || '<p class="hint">還沒有對話紀錄。</p>';
  }
  function sheetSessions() {
    return `<div class="sheet glass" role="dialog" aria-modal="true" aria-label="對話紀錄">
      <button class="sheet-x" data-act="close" aria-label="關閉">${ic('x')}</button>
      <h2 style="font-size:23px;font-weight:600;margin-bottom:14px">對話紀錄</h2>${sessionList()}</div>`;
  }
  function viewChat() {
    const body = state.chat
      ? `<div class="msgs" id="msgs">${messagesHtml()}</div>${composer()}`
      : `<div class="talk-empty"><h1>想查什麼？</h1>${composer()}</div>`;
    return `<div class="chat"><aside class="sessions glass" aria-label="對話紀錄">
      <button class="btn" data-act="new-session">${ic('plus')}新對話</button>${sessionList()}</aside>
      <section class="talk"><div class="chat-bar"><button class="btn small" data-act="sessions">${ic('chat')}對話紀錄</button>
        <button class="btn small" data-act="new-session">${ic('plus')}新對話</button></div>${body}</section></div>`;
  }
  /** 回答還在進行時，每隔一小段時間重讀這段對話；只更新訊息區，不動使用者正在打的字。 */
  let chatTimer;
  function watchChat() {
    clearTimeout(chatTimer);
    if (!isWorking()) return;
    const id = state.chat.id;
    chatTimer = setTimeout(async () => {
      const got = await run(() => api('GET', `/api/chats/${id}`));
      if (!state.me || state.chat?.id !== id) return;
      if (got) state.chat = got.chat;
      if (!isWorking()) state.chats = (await run(() => api('GET', '/api/chats')))?.chats ?? state.chats;
      const box = document.getElementById('msgs');
      if (state.view === 'chat' && box) {
        if (isWorking()) box.innerHTML = messagesHtml(); else render();
        window.scrollTo(0, document.body.scrollHeight);
      }
      watchChat();
    }, CHAT_REFRESH_MS);
  }
  async function send() {
    const question = state.draft.trim();
    if (!question || isWorking()) return false;
    const sent = await run(() => api('POST', '/api/chats/ask', state.chat ? { chat: state.chat.id, question } : { question }));
    if (!sent) return false;
    const isNew = !state.chat;
    state.chat = sent.chat; state.draft = '';
    if (isNew) state.chats.unshift({ id: sent.chat.id, title: sent.chat.title, updatedAt: sent.chat.updatedAt });
    watchChat();
    return true;
  }

  /* ---------- 探索 ---------- */
  function kbTile(kb) {
    return `<button class="tile" data-act="kb" data-arg="${esc(kb.name)}">${appIcon(kb)}
      ${entryOf(kb.name) ? `<span class="badge" aria-label="已加入我的知識庫">${ic('tick')}</span>` : ''}
      <span class="tile-name">${esc(kb.title)}</span></button>`;
  }
  const departmentsInUse = () => [...new Set(state.kbs.map((k) => k.department))].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b, 'zh-Hant'));
  function marketBody() {
    if (!state.kbs.length) return '<div class="empty glass">目前還沒有任何知識庫。管理員加入資料來源並整理完成後，會出現在這裡。</div>';
    const q = state.q.trim().toLowerCase();
    const html = departmentsInUse().filter((d) => state.dept === 'all' || d === state.dept).map((d) => {
      const kbs = state.kbs.filter((k) => k.department === d && (!q || (k.title + k.description + k.category + k.name).toLowerCase().includes(q)));
      if (!kbs.length) return '';
      const cats = [...new Set(kbs.map((k) => k.category))].sort();
      return `<section class="dept"><h2>${esc(deptLabel(d))}</h2>${cats.map((c) => `<div class="shelf glass"><h3>${esc(c)}</h3>
        <div class="tiles">${kbs.filter((k) => k.category === c).map(kbTile).join('')}</div></div>`).join('')}</section>`;
    }).join('');
    return html || `<div class="empty glass">找不到符合「${esc(state.q)}」的知識庫。換個關鍵字，或選「全部」再找一次。</div>`;
  }
  function viewMarket() {
    const pills = ['all', ...departmentsInUse()].map((d) =>
      `<button data-act="dept" data-arg="${esc(d)}" aria-pressed="${state.dept === d}">${d === 'all' ? '全部' : esc(deptLabel(d))}</button>`).join('');
    return `<div class="view"><div class="view-head"><div><h1>探索知識庫</h1><p>各部門整理好的知識庫。挑喜歡的加入，就能在對話裡查詢。</p></div>
      <label class="field glass">${ic('search')}<input id="q" type="search" placeholder="搜尋知識庫" value="${esc(state.q)}" aria-label="搜尋知識庫"></label></div>
      ${state.kbs.length ? `<div class="pills glass" role="group" aria-label="依部門篩選" style="width:fit-content">${pills}</div>` : ''}
      <div id="market-body">${marketBody()}</div></div>`;
  }

  /* ---------- 我的知識庫 ---------- */
  function mineTile(e, extra = '') {
    const kb = kbOf(e.id);
    return `<button class="tile ${e.on ? '' : 'off'}" draggable="true" data-drag="${esc(kb.name)}" ${extra} data-act="kb" data-arg="${esc(kb.name)}">
      ${appIcon(kb)}<span class="tile-name">${esc(kb.title)}</span>${e.on ? '' : '<span class="tile-sub">已關閉</span>'}</button>`;
  }
  function viewMine() {
    const tiles = state.mine.map((m, i) => {
      if (m.type === 'kb') return mineTile(m, `data-drop-kb="${esc(m.id)}"`);
      const on = m.items.filter((e) => e.on).length;
      return `<button class="tile" data-drop-group="${i}" data-act="group" data-arg="${i}">
        <span class="folder glass">${m.items.slice(0, 4).map((e) => appIcon(kbOf(e.id), e.on ? '' : 'dim')).join('')}</span>
        <span class="tile-name">${esc(m.name)}</span><span class="tile-sub">啟用 ${on} / ${m.items.length}</span></button>`;
    }).join('');
    const body = state.mine.length ? `<div class="shelf glass"><div class="tiles">${tiles}</div></div>
      <p class="hint">把一個知識庫拖到另一個上面，就會變成群組。點開群組可以整組啟用或關閉。</p>`
      : `<div class="empty glass">你還沒有加入任何知識庫。<div class="acts" style="justify-content:center"><button class="btn primary" data-act="go" data-arg="market">去探索知識庫</button></div></div>`;
    return `<div class="view"><div class="view-head"><div><h1>我的知識庫</h1><p>啟用的知識庫才會在對話裡被查詢。目前啟用 ${enabledCount()} 個。</p></div>
      <button class="btn" data-act="go" data-arg="market">${ic('plus')}加入更多</button></div>${body}</div>`;
  }

  /* ---------- 管理 ---------- */
  const scopeLabel = (a) => (a.scope === 'all' ? '全事業處' : a.scope === 'departments' ? `指定部門：${a.departments.join('、')}` : `指定名單：${a.users.join('、')}`);
  function adminUsers() {
    const pending = state.users.filter((u) => u.status === 'pending');
    const pend = pending.map((u) => `<div class="line"><span class="tag warn">等待審核</span><div><b>${esc(u.name)}</b><small class="mono">${esc(u.account)}</small></div>
      <div class="where">${esc(u.department)}<small>${esc(day(u.createdAt))} 申請</small></div>
      <div class="acts" style="margin:0"><button class="btn primary small" data-act="review" data-arg="${esc(u.account)}:approve">核准</button>
      <button class="btn small danger" data-act="review" data-arg="${esc(u.account)}:reject">拒絕</button></div></div>`).join('');
    const rest = state.users.filter((u) => u.status !== 'pending').map((u) => `<div class="line">
      <span class="tag ${u.status === 'rejected' ? 'bad' : u.role === 'admin' ? 'ok' : ''}">${u.status === 'rejected' ? '已拒絕' : u.role === 'admin' ? '管理員' : '使用者'}</span>
      <div><b>${esc(u.name)}</b><small class="mono">${esc(u.account)}</small></div><div class="where">${esc(u.department)}</div><span></span></div>`).join('');
    return `<section class="panel glass"><h2>申請中的帳號 ${pending.length ? `<span class="count">${pending.length}</span>` : ''}</h2>
      <div class="list">${pend || '<p class="hint">沒有等待審核的申請。</p>'}</div></section>
      <section class="panel glass"><h2>所有帳號</h2><div class="list">${rest}</div></section>
      <section class="panel glass"><h2>部門清單</h2><p class="hint" style="margin:0 0 12px">申請帳號的人要從這份清單選部門；知識庫指定給部門看時也用這份清單。</p>
      <form class="form" id="dept-form"><label>部門（一行一個）<textarea name="departments" rows="${Math.max(3, state.status.departments.length + 1)}">${esc(state.status.departments.join('\n'))}</textarea></label>
      <div class="acts" style="margin:0"><button class="btn primary small" type="submit">儲存部門清單</button></div></form></section>`;
  }
  function adminKbs() {
    const rows = state.adminKbs.map((kb) => `<div class="q">${appIcon(kb)}<div><div class="q-name">${esc(kb.title)}<small class="mono">${esc(kb.name)}</small></div>
      <div class="faint" style="font-size:13px;margin-top:2px">${esc(deptLabel(kb.department))}　${esc(kb.category)}　誰看得到：${esc(scopeLabel(kb.access))}</div></div>
      <button class="btn small" data-act="access" data-arg="${esc(kb.name)}">設定誰看得到</button></div>`).join('');
    const problems = state.problems.map((p) => `<div class="card fail"><div class="fail-main"><b class="mono">${esc(p.folder)}</b><p>${esc(p.reason)}</p></div><span class="tag bad">沒有載入</span></div>`).join('');
    return `<section class="panel glass"><h2>知識庫</h2>${rows || '<p class="hint">後端的資料夾裡還沒有知識庫。資料來源與自動整理會在之後的階段接上。</p>'}</section>
      ${problems ? `<section class="panel glass"><h2>沒有載入的資料夾 <span class="count">${state.problems.length}</span></h2><div class="need">${problems}</div></section>` : ''}`;
  }
  const RUN_STATE = { running: ['進行中', ''], done: ['完成', 'ok'], failed: ['失敗', 'bad'], interrupted: ['被中斷', 'warn'] };
  const TRIGGER = { manual: '手動', schedule: '排程', resume: '接續上次' };
  function runCounts(r) {
    const c = r.counts;
    const parts = [`找到 ${c.found} 份`, c.added && `新增 ${c.added}`, c.changed && `有變動 ${c.changed}`, c.removed && `來源已刪除 ${c.removed}`, c.failed && `沒取回 ${c.failed}`].filter(Boolean);
    return parts.join('，');
  }
  const STAGE_NAME = { convert: '轉檔', classify: '分類', approval: '等待批准', ingest: '寫入知識庫', done: '完成', failed: '沒有成功', skipped: '沒有收' };
  function proposalCard(p) {
    return `<div class="card prop"><span class="app-icon" aria-hidden="true"><svg><use href="#g-pulse"/></svg></span><div>
      <span class="tag warn">建議建立新的知識庫</span><h3 style="margin-top:8px">${esc(p.title)}</h3>
      <p class="muted" style="margin-top:4px">${esc(p.reason)}</p>
      <dl><dt>代號</dt><dd class="mono">${esc(p.name)}</dd><dt>描述</dt><dd>${esc(p.description)}</dd>
      <dt>部門與分類</dt><dd>${esc(deptLabel(p.department))}　${esc(p.category)}</dd><dt>機密等級</dt><dd>${esc(levelLabel(p.confidentiality))}</dd>
      <dt>等待中的文件</dt><dd>${p.waiting} 份，例如 <span class="mono">${p.samples.map(esc).join('、')}</span></dd></dl>
      <div class="acts"><button class="btn primary small" data-act="proposal" data-arg="${p.id}:approve">看過欄位後批准</button>
      <button class="btn small" data-act="proposal" data-arg="${p.id}:assign">改放到既有知識庫</button>
      <button class="btn small danger" data-act="proposal" data-arg="${p.id}:reject">不收這些文件</button></div></div></div>`;
  }
  function adminPipeline() {
    const pl = state.pipeline;
    const stages = ['convert', 'classify', 'approval', 'ingest', 'done', 'failed', 'skipped']
      .map((k) => `<div class="stage ${pl.stages[k] ? (k === 'approval' || k === 'failed' ? 'hold' : '') : 'zero'}"><b>${pl.stages[k]}</b><span>${STAGE_NAME[k]}</span></div>`).join('');
    const working = pl.working.map((w) => `<small class="mono">${STAGE_NAME[w.stage]}中：${esc(w.key)}</small>`).join('');
    const blocked = pl.blocked ? `<div class="card fail"><div class="fail-main"><b>流程停下來了</b><p>${esc(pl.blocked)}</p></div><span class="tag warn">停住</span>
      <button class="btn small" data-act="pipeline-resume">繼續</button></div>` : '';
    const failed = pl.failed.map((f) => `<div class="card fail"><div class="fail-main"><b class="mono">${esc(f.key)}</b>
      <p>在「${STAGE_NAME[f.failedAt] ?? ''}」沒有成功：${esc(f.error)}</p></div><span class="tag bad">沒有成功</span>
      <button class="btn small" data-act="pipeline-retry" data-arg="${esc(f.id)}">重試</button></div>`).join('');
    const need = pl.proposals.length + pl.failed.length + (pl.blocked ? 1 : 0);
    const skipped = pl.skipped.map((f) => `<div class="doc"><span class="tag">沒有收</span><div class="mono">${esc(f.key)}<small>${esc(f.error)}</small></div><small>${esc(f.sourceName)}</small></div>`).join('');
    const running = state.runs.filter((r) => r.state === 'running').map((r) => {
      const done = r.counts.fetched + r.counts.failed;
      const listing = r.phase === 'listing';
      return `<div class="q"><span class="tag">${TRIGGER[r.trigger]}</span><div><div class="q-name">${esc(r.sourceName)}<small>${listing ? '正在列出來源裡的文件' : `正在取回原始檔，${esc(runCounts(r))}`}</small></div>
        <div class="bar"><i style="width:${listing || !r.toFetch ? 0 : Math.round(done / r.toFetch * 100)}%"></i></div></div><span class="q-num">${listing ? '' : `${done} / ${r.toFetch}`}</span></div>`;
    }).join('');
    const past = state.runs.filter((r) => r.state !== 'running').map((r) => {
      const [label, cls] = RUN_STATE[r.state];
      const errors = r.errors.map((e) => `<small class="mono">${esc(e.key)}：${esc(e.message)}</small>`).join('');
      return `<div class="line"><span class="tag ${cls}">${label}</span><div><b>${esc(r.sourceName)}</b><small>${TRIGGER[r.trigger]}，${esc(when(r.startedAt))}</small></div>
        <div class="where wrap">${esc(r.error ?? runCounts(r))}${errors}</div><span></span></div>`;
    }).join('');
    return `<section class="panel glass"><h2>文件現在在哪一步</h2><div class="stages seven">${stages}</div>
      ${working ? `<div class="working">${working}</div>` : ''}
      <p class="hint">同一個知識庫一次寫入一份文件，寫完會再對照原文檢查一次，所以這一步最花時間。</p></section>
      <section class="panel glass"><h2 style="justify-content:space-between"><span>需要你處理 ${need ? `<span class="count">${need}</span>` : ''}</span>
      ${pl.failed.length > 1 ? '<button class="btn small" data-act="pipeline-retry" data-arg="">全部重試</button>' : ''}</h2>
      ${need ? `<div class="need">${blocked}${pl.proposals.map(proposalCard).join('')}${failed}</div>` : '<p class="hint">目前沒有需要你處理的項目。</p>'}</section>
      ${skipped ? `<section class="panel glass"><h2>沒有收的文件</h2><div class="docs">${skipped}</div></section>` : ''}
      <section class="panel glass"><h2>正在掃描</h2>${running || '<p class="hint">目前沒有掃描在進行。</p>'}</section>
      <section class="panel glass"><h2>最近的掃描</h2><div class="list">${past || '<p class="hint">還沒有掃描紀錄。到「資料來源」新增一個來源並掃描。</p>'}</div></section>`;
  }
  function adminSources() {
    const rows = state.sources.map((s) => {
      const state_ = s.running ? ['掃描中', ''] : !s.enabled ? ['已停用', 'warn'] : s.docs.failed ? ['有文件沒取回', 'bad'] : ['正常', 'ok'];
      return `<div class="line"><span class="tag ${state_[1]}">${state_[0]}</span><div><b>${esc(s.name)}</b><small>${s.docs.waiting + s.docs.failed} 份文件${s.extensions.length ? `，只收 ${esc(s.extensions.join('、'))}` : ''}</small></div>
        <div class="where mono">${esc(s.path)}<small>${esc(every(s.intervalMinutes))}，上次掃描 ${esc(when(s.lastScanAt))}</small></div>
        <div class="acts" style="margin:0"><button class="btn primary small" data-act="scan" data-arg="${s.id}" ${s.running ? 'disabled' : ''}>立即掃描</button>
        <button class="btn small" data-act="docs" data-arg="${s.id}">看文件</button><button class="btn small" data-act="source" data-arg="${s.id}">修改</button></div></div>`;
    }).join('');
    return `<section class="panel glass"><h2 style="justify-content:space-between">監看中的資料來源
      <button class="btn primary small" data-act="source" data-arg="">${ic('plus')}新增來源</button></h2>
      <div class="list">${rows || '<p class="hint">還沒有資料來源。新增一個資料夾，後端會定時去看有沒有新的或變動的文件。</p>'}</div>
      <p class="hint">目前支援資料夾（包含網路資料夾）。SVN、Bitbucket、Jira、SharePoint 之後接上。</p></section>`;
  }
  function adminModels() {
    const rows = state.models.map((m) => {
      const t = state.modelTests[m.id];
      const result = t === 'testing' ? '<small>測試中</small>' : t ? `<small class="${t.ok ? 'good' : 'bad-text'}">${esc(t.message)}${t.ok ? `（${t.ms} 毫秒）` : ''}</small>` : '';
      return `<div class="line"><b>${esc(m.name)}</b><div class="mono">${esc(m.model)}<small>同時 ${m.concurrency} 個請求</small></div>
        <div class="where wrap mono">${esc(m.baseUrl)}<small>${m.hasKey ? `金鑰放在 ${esc(m.apiKeyHeader)}` : '沒有設定金鑰'}</small>${result}</div>
        <div class="acts" style="margin:0"><button class="btn small" data-act="model-test" data-arg="${m.id}" ${t === 'testing' ? 'disabled' : ''}>測試連線</button>
        <button class="btn small" data-act="model" data-arg="${m.id}">修改</button></div></div>`;
    }).join('');
    return `<section class="panel glass"><h2 style="justify-content:space-between">模型端點
      <button class="btn primary small" data-act="model" data-arg="">${ic('plus')}新增端點</button></h2>
      <div class="list">${rows || '<p class="hint">還沒有模型端點。新增一個 OpenAI 相容的端點，之後整理文件與回答問題都會用它。</p>'}</div></section>`;
  }
  function viewAdmin() {
    if (state.me.role !== 'admin') return '<div class="view"><div class="empty glass">這一頁只有管理員可以使用。</div></div>';
    const tabs = [['pipeline', '處理進度'], ['sources', '資料來源'], ['models', '模型'], ['kbs', '知識庫'], ['users', '帳號']];
    const body = { users: adminUsers, kbs: adminKbs, sources: adminSources, pipeline: adminPipeline, models: adminModels }[state.adminTab]();
    return `<div class="view"><div class="view-head"><div><h1>管理</h1><p>設定要監看的資料來源與模型，看文件處理到哪裡，審核帳號。</p></div>
      <div class="pills glass" role="group" aria-label="管理分頁">${tabs.map(([id, name]) =>
        `<button data-act="admin-tab" data-arg="${id}" aria-pressed="${state.adminTab === id}">${name}</button>`).join('')}</div></div>${body}</div>`;
  }

  /* ---------- 浮層 ---------- */
  const closeX = `<button class="sheet-x" data-act="close" aria-label="關閉">${ic('x')}</button>`;
  function sheetKb(s) {
    const kb = kbOf(s.id), mine = entryOf(s.id), g = groupOf(s.id);
    const delta = (u) => `<div class="delta">${u.created.length ? `<span class="tag ok">新增 ${u.created.length} 頁</span>` : ''}${u.updated.length ? `<span class="tag">修改 ${u.updated.length} 頁</span>` : ''}</div>`;
    const hist = s.history === null ? '<p class="hint">正在讀取更新紀錄。</p>'
      : s.updates.length ? `<ul class="hist">${s.updates.map((u) => `<li><time>${esc(day(u.at))}</time><p>${esc(u.summary)}<small class="mono">${esc(u.source)}</small></p>${delta(u)}</li>`).join('')}</ul>`
      : s.history.length ? `<ul class="hist">${s.history.map((h) => `<li><time>${esc(day(h.at))}</time><p>${esc(h.text)}</p></li>`).join('')}</ul>`
        : '<p class="hint">還沒有更新紀錄。</p>';
    const mineRows = mine ? `<div class="row-sw"><div><b>在對話中查詢</b><div class="faint" style="font-size:13px">關閉後仍留在我的知識庫，只是不會被查詢。</div></div>
      ${sw('toggle', s.id, mine.on, '在對話中查詢 ' + kb.title)}</div>` : '';
    return `<div class="sheet glass" role="dialog" aria-modal="true" aria-label="${esc(kb.title)}">${closeX}
      <div class="kb-top">${appIcon(kb)}<div><h2>${esc(kb.title)}</h2><div class="tags">
        <span class="tag">${esc(deptLabel(kb.department))}</span><span class="tag">${esc(kb.category)}</span><span class="tag">${esc(levelLabel(kb.confidentiality))}</span></div></div></div>
      <p class="kb-desc">${esc(kb.description)}</p>
      <div class="stats"><div><b>${kb.pages}</b><span>知識頁</span></div><div><b>${kb.sources}</b><span>原始文件</span></div>
        <div><b>${esc(day(kb.updatedAt).slice(5).replace('-', '/') || '無')}</b><span>最近更新</span></div></div>
      ${mineRows}<h3>更新紀錄</h3>${hist}
      <div class="sheet-actions">${mine
        ? `<button class="btn danger" data-act="remove" data-arg="${esc(s.id)}">從我的知識庫移除</button>${g ? `<button class="btn" data-act="ungroup" data-arg="${esc(s.id)}">移出「${esc(g.name)}」</button>` : ''}`
        : `<button class="btn primary" data-act="add" data-arg="${esc(s.id)}">${ic('plus')}加入我的知識庫</button>`}</div></div>`;
  }
  function sheetGroup(g) {
    return `<div class="sheet wide glass" role="dialog" aria-modal="true" aria-label="群組">${closeX}
      <input class="group-name" id="group-name" value="${esc(g.name)}" maxlength="30" aria-label="群組名稱">
      <div class="row-sw"><div><b>整組啟用</b><div class="faint" style="font-size:13px">一次打開或關閉這個群組裡的 ${g.items.length} 個知識庫。</div></div>
        ${sw('group-toggle', '', g.items.some((e) => e.on), '整組啟用')}</div>
      <div class="group-grid"><div class="tiles">${g.items.map((e) => mineTile(e)).join('')}</div></div>
      <p class="hint">點一個知識庫可以單獨開關。把它拖到這個視窗外面，就會移出群組。</p>
      <div class="sheet-actions"><button class="btn danger" data-act="dissolve">解散群組</button></div></div>`;
  }
  function sheetAccess(s) {
    const kb = state.adminKbs.find((k) => k.name === s.name);
    const scopes = [['all', '全事業處'], ['departments', '指定部門'], ['users', '指定名單']];
    const depts = state.status.departments.map((d) => `<label class="ck"><input type="checkbox" name="dept" value="${esc(d)}" ${s.departments.includes(d) ? 'checked' : ''}><i>${ic('tick')}</i>${esc(d)}</label>`).join('');
    return `<form class="sheet glass" id="access-form" role="dialog" aria-modal="true" aria-label="設定誰看得到">${closeX}
      <h2 style="font-size:23px;font-weight:600">誰看得到「${esc(kb.title)}」</h2>
      <p class="kb-desc" style="margin-top:8px">看不到的人在「探索」裡找不到它，也不能加入或查詢。管理員一律看得到。</p>
      <div class="form"><div class="choice">${scopes.map(([id, name]) => `<button type="button" data-act="access-scope" data-arg="${id}" aria-pressed="${s.scope === id}">${name}</button>`).join('')}</div>
        ${s.scope === 'departments' ? `<div class="cks">${depts || '<p class="hint">還沒有任何部門。</p>'}</div>` : ''}
        ${s.scope === 'users' ? `<label>帳號（用逗號分開）<input class="mono" name="users" value="${esc(s.users.join(', '))}" placeholder="例如：jy.lin, bh.chen"></label>` : ''}
        ${s.error ? `<div class="form-error" role="alert">${esc(s.error)}</div>` : ''}</div>
      <div class="sheet-actions"><button class="btn primary" type="submit">儲存設定</button><button class="btn" type="button" data-act="close">取消</button></div></form>`;
  }
  const val = (s, k) => esc(s.fields[k] ?? '');
  const sheetError = (s) => (s.error ? `<div class="form-error" role="alert">${esc(s.error)}</div>` : '');
  const sheetButtons = (s, what) => `<div class="sheet-actions"><button class="btn primary" type="submit">${s.id ? '儲存' : what}</button><button class="btn" type="button" data-act="close">取消</button>
    ${s.id ? `<button class="btn danger" type="button" data-act="${s.type}-remove" style="margin-left:auto">移除</button>` : ''}</div>`;
  function sheetSource(s) {
    return `<form class="sheet glass" id="source-form" role="dialog" aria-modal="true" aria-label="資料來源">${closeX}
      <h2 style="font-size:23px;font-weight:600">${s.id ? '修改資料來源' : '新增資料來源'}</h2>
      <div class="form"><label>名稱<input name="name" value="${val(s, 'name')}" placeholder="例如：韌體部共用文件" maxlength="60"></label>
      <label>資料夾位置<input class="mono" name="path" value="${val(s, 'path')}" placeholder="\\\\fileserver\\share\\docs" spellcheck="false"></label>
      <label>只收哪些副檔名（留空代表全部都收）<input class="mono" name="extensions" value="${val(s, 'extensions')}" placeholder="pdf, docx, pptx, xlsx, md" spellcheck="false"></label>
      <label>每隔幾分鐘自動掃描（填 0 代表只手動掃描）<input name="intervalMinutes" inputmode="numeric" value="${val(s, 'intervalMinutes')}"></label>
      <div><div class="muted" style="font-size:13px;margin-bottom:6px">Office 與 PDF 怎麼轉成文字</div><div class="choice" id="mode-choice">
        <button type="button" data-act="pick-dept" data-arg="fast" aria-pressed="${s.fields.convertMode !== 'precise'}">快速：只抽文字與表格</button>
        <button type="button" data-act="pick-dept" data-arg="precise" aria-pressed="${s.fields.convertMode === 'precise'}">精準：另外請模型看圖，比較慢</button></div></div>
      <label class="ck"><input type="checkbox" name="enabled" ${s.fields.enabled ? 'checked' : ''}><i>${ic('tick')}</i>啟用自動掃描</label>
      ${sheetError(s)}</div>
      <p class="hint">位置是後端那台電腦看到的路徑，而且執行後端的帳號要有權限讀取。儲存時會先確認讀得到。精準轉檔要先在 to-markdown 的設定檔填好看圖模型。</p>
      ${sheetButtons(s, '新增來源')}</form>`;
  }
  function sheetModel(s) {
    return `<form class="sheet glass" id="model-form" role="dialog" aria-modal="true" aria-label="模型端點">${closeX}
      <h2 style="font-size:23px;font-weight:600">${s.id ? '修改模型端點' : '新增模型端點'}</h2>
      <div class="form"><label>名稱<input name="name" value="${val(s, 'name')}" placeholder="例如：主要模型" maxlength="60"></label>
      <label>端點網址（OpenAI 相容）<input class="mono" name="baseUrl" value="${val(s, 'baseUrl')}" placeholder="http://10.0.0.5:8000/v1" spellcheck="false"></label>
      <label>模型名稱<input class="mono" name="model" value="${val(s, 'model')}" spellcheck="false"></label>
      <label>金鑰${s.hasKey ? '（留空代表沿用現在的金鑰）' : '（端點不需要就留空）'}<input class="mono" name="apiKey" type="password" autocomplete="off" value=""></label>
      <label>金鑰放在哪個標頭<input class="mono" name="apiKeyHeader" value="${val(s, 'apiKeyHeader')}" spellcheck="false"></label>
      <label>同時最多幾個請求<input name="concurrency" inputmode="numeric" value="${val(s, 'concurrency')}"></label>
      ${sheetError(s)}</div>
      <p class="hint">標頭是 Authorization 時會自動在金鑰前面加上 Bearer。金鑰存在後端，不會再顯示出來。</p>
      ${sheetButtons(s, '新增端點')}</form>`;
  }
  function sheetProposal(s) {
    const p = state.pipeline.proposals.find((x) => x.id === s.id);
    if (s.mode === 'assign') {
      const kbs = state.adminKbs.map((k) => `<button type="button" data-act="proposal-kb" data-arg="${esc(k.name)}" aria-pressed="${s.kb === k.name}">${esc(k.title)}</button>`).join('');
      return `<form class="sheet glass" id="proposal-form" role="dialog" aria-modal="true" aria-label="改放到既有知識庫">${closeX}
        <h2 style="font-size:23px;font-weight:600">改放到既有知識庫</h2>
        <p class="kb-desc" style="margin-top:8px">不建立「${esc(p.title)}」，把等待中的 ${p.waiting} 份文件放進你選的知識庫。</p>
        <div class="form"><div class="choice">${kbs || '<p class="hint">還沒有任何知識庫可以選。</p>'}</div>${sheetError(s)}</div>
        <div class="sheet-actions"><button class="btn primary" type="submit">放進這個知識庫</button><button class="btn" type="button" data-act="close">取消</button></div></form>`;
    }
    if (s.mode === 'reject') {
      return `<form class="sheet glass" id="proposal-form" role="dialog" aria-modal="true" aria-label="不收這些文件">${closeX}
        <h2 style="font-size:23px;font-weight:600">不收這些文件</h2>
        <p class="kb-desc" style="margin-top:8px">不建立「${esc(p.title)}」，等待中的 ${p.waiting} 份文件也不會放進任何知識庫。原始檔會留著，文件內容更新時會重新分類。</p>
        <div class="form">${sheetError(s)}</div>
        <div class="sheet-actions"><button class="btn primary" type="submit">確定不收</button><button class="btn" type="button" data-act="close">取消</button></div></form>`;
    }
    const levels = ['public', 'internal', 'confidential'].map((l) => `<button type="button" data-act="proposal-level" data-arg="${l}" aria-pressed="${s.fields.confidentiality === l}">${levelLabel(l)}</button>`).join('');
    return `<form class="sheet glass" id="proposal-form" role="dialog" aria-modal="true" aria-label="批准新的知識庫">${closeX}
      <h2 style="font-size:23px;font-weight:600">批准新的知識庫</h2>
      <p class="kb-desc" style="margin-top:8px">這些欄位是模型提的，可以先改再批准。批准後會建立知識庫，等待中的 ${p.waiting} 份文件接著往下走。</p>
      <div class="form"><label>名稱<input name="title" value="${val(s, 'title')}"></label>
      <label>代號（小寫英數與連字號，建立後不能改）<input class="mono" name="name" value="${val(s, 'name')}" spellcheck="false"></label>
      <label>描述<input name="description" value="${val(s, 'description')}"></label>
      <label>部門（可以留空）<input name="department" value="${val(s, 'department')}"></label>
      <label>分類（小寫英數與連字號）<input class="mono" name="category" value="${val(s, 'category')}" spellcheck="false"></label>
      <div><div class="muted" style="font-size:13px;margin-bottom:6px">機密等級</div><div class="choice">${levels}</div></div>
      ${sheetError(s)}</div>
      <div class="sheet-actions"><button class="btn primary" type="submit">批准並建立</button><button class="btn" type="button" data-act="close">取消</button></div></form>`;
  }
  const readProposalForm = () => { const form = document.getElementById('proposal-form'); if (form && state.sheet.mode === 'approve') Object.assign(state.sheet.fields, Object.fromEntries(new FormData(form))); };
  const DOC_STATUS = { waiting: ['等待整理', ''], failed: ['沒有取回', 'bad'], removed: ['來源已刪除', 'warn'] };
  function sheetDocs(s) {
    const source = state.sources.find((x) => x.id === s.id);
    const filters = [['', '全部'], ['waiting', '等待整理'], ['failed', '沒有取回'], ['removed', '來源已刪除']].map(([id, name]) =>
      `<button type="button" data-act="docs-filter" data-arg="${id}" aria-pressed="${s.status === id}">${name}</button>`).join('');
    const rows = s.docs === null ? '<p class="hint">正在讀取。</p>' : s.docs.length ? s.docs.map((d) => { const [label, cls] = DOC_STATUS[d.status];
      return `<div class="doc"><span class="tag ${cls}">${label}</span><div class="mono">${esc(d.key)}${d.error ? `<small>${esc(d.error)}</small>` : ''}</div><small>${esc(when(d.fetchedAt))}</small></div>`; }).join('')
      : '<p class="hint">沒有符合的文件。</p>';
    return `<div class="sheet wide glass" role="dialog" aria-modal="true" aria-label="文件清單">${closeX}
      <h2 style="font-size:23px;font-weight:600">${esc(source?.name ?? '')}的文件</h2>
      <div class="choice" style="margin-top:14px">${filters}</div><div class="docs">${rows}</div>
      ${s.docs && s.total > s.docs.length ? `<p class="hint">共 ${s.total} 份，這裡只列出前 ${s.docs.length} 份。</p>` : ''}</div>`;
  }
  function renderLayer() {
    const s = state.sheet;
    if (!s) { layer.innerHTML = ''; return; }
    const html = { kb: () => sheetKb(s), group: () => sheetGroup(s.group), access: () => sheetAccess(s), source: () => sheetSource(s), model: () => sheetModel(s), docs: () => sheetDocs(s), proposal: () => sheetProposal(s), sessions: sheetSessions }[s.type]();
    layer.innerHTML = `<div class="overlay" data-overlay>${html}</div>`;
  }

  function render() {
    nav.hidden = !state.me;
    if (!state.me) { main.innerHTML = viewAuth(); layer.innerHTML = ''; return; }
    document.getElementById('me-name').textContent = state.me.name;
    const adminBtn = nav.querySelector('[data-go="admin"]');
    adminBtn.hidden = state.me.role !== 'admin';
    document.getElementById('admin-dot').hidden = !state.users.some((u) => u.status === 'pending');
    nav.querySelectorAll('[data-go]').forEach((b) => b.removeAttribute('aria-current'));
    nav.querySelector(`[data-go="${state.view}"]`)?.setAttribute('aria-current', 'page');
    main.innerHTML = { chat: viewChat, market: viewMarket, mine: viewMine, admin: viewAdmin }[state.view]();
    renderLayer();
    if (state.view === 'chat' && state.chat) window.scrollTo(0, document.body.scrollHeight);
  }
  let toastTimer;
  function toast(text) {
    document.querySelectorAll('.toast').forEach((t) => t.remove());
    const el = document.createElement('div');
    el.className = 'toast glass'; el.setAttribute('role', 'status'); el.textContent = text;
    document.body.appendChild(el);
    clearTimeout(toastTimer); toastTimer = setTimeout(() => el.remove(), 3200);
  }

  /* ---------- 事件 ---------- */
  const acts = {
    go: async (v) => { state.view = v; state.sheet = null; window.scrollTo(0, 0); if (v === 'admin' && state.me.role === 'admin') await run(loadAdmin); },
    'auth-mode': (m) => { state.authMode = m; state.authError = ''; state.authNote = ''; },
    'pick-dept': (d, el) => { el.parentElement.querySelectorAll('button').forEach((b) => b.setAttribute('aria-pressed', String(b === el))); return false; },
    logout: async () => { await run(() => api('POST', '/api/logout', {})); state.me = null; state.sheet = null; await run(loadStatus); },
    dept: (d) => { state.dept = d; },
    kb: (id) => {
      const sheet = { type: 'kb', id, history: null, updates: [], back: state.sheet?.type === 'group' ? state.sheet : null };
      state.sheet = sheet;
      run(async () => { const kb = (await api('GET', `/api/kbs/${encodeURIComponent(id)}`)).kb; sheet.updates = kb.updates; sheet.history = kb.history; if (state.sheet === sheet) renderLayer(); });
    },
    group: (i) => { state.sheet = { type: 'group', group: state.mine[+i] }; },
    close: () => { const back = state.sheet?.back; state.sheet = back && state.mine.includes(back.group) ? back : null; },
    add: async (id) => { state.mine.push({ type: 'kb', id, on: true }); await saveMine(); toast(`已加入「${kbOf(id).title}」`); },
    remove: async (id) => { takeOut(id); state.sheet = null; await saveMine(); toast(`已移除「${kbOf(id).title}」`); },
    ungroup: async (id) => { const e = takeOut(id); state.mine.push({ type: 'kb', id, on: e.on }); state.sheet = null; await saveMine(); },
    dissolve: async () => { const g = state.sheet.group; state.mine.splice(state.mine.indexOf(g), 1, ...g.items.map((e) => ({ type: 'kb', ...e }))); state.sheet = null; await saveMine(); },
    session: async (id) => {
      const got = await run(() => api('GET', `/api/chats/${id}`));
      if (got) { state.chat = got.chat; state.sheet = null; watchChat(); }
    },
    sessions: () => { state.sheet = { type: 'sessions' }; },
    'new-session': () => { state.chat = null; state.sheet = null; },
    'del-session': async (id) => {
      if (!(await run(() => api('DELETE', `/api/chats/${id}`)))) return;
      state.chats = state.chats.filter((c) => c.id !== id);
      if (state.chat?.id === id) state.chat = null;
      toast('已刪除對話');
    },
    send: async () => { if (!(await send())) return false; },
    'admin-tab': (t) => { state.adminTab = t; },
    review: async (arg) => {
      const [account, decision] = arg.split(':');
      const done = await run(() => api('POST', `/api/admin/users/${encodeURIComponent(account)}/${decision}`, {}));
      if (done) toast(decision === 'approve' ? `已核准 ${done.user.name}` : `已拒絕 ${done.user.name} 的申請`);
      await run(loadAdmin);
    },
    access: (name) => { const a = state.adminKbs.find((k) => k.name === name).access; state.sheet = { type: 'access', name, scope: a.scope, departments: [...a.departments], users: [...a.users], error: '' }; },
    proposal: (arg) => {
      const [id, mode] = arg.split(':');
      const p = state.pipeline.proposals.find((x) => x.id === id);
      state.sheet = { type: 'proposal', id, mode, kb: '', error: '', fields: { name: p.name, title: p.title, description: p.description, department: p.department, category: p.category, confidentiality: p.confidentiality } };
    },
    'proposal-level': (level) => { readProposalForm(); state.sheet.fields.confidentiality = level; },
    'proposal-kb': (kb) => { state.sheet.kb = kb; },
    'pipeline-resume': async () => { await run(() => api('POST', '/api/admin/pipeline/resume')); await run(loadScans); },
    'pipeline-retry': async (id) => { await run(() => api('POST', '/api/admin/pipeline/retry', id ? { id } : {})); await run(loadScans); },
    scan: async (id) => { if (await run(() => api('POST', `/api/admin/sources/${id}/scan`))) toast('開始掃描，進度在「處理進度」'); await run(loadScans); },
    source: (id) => {
      const s = state.sources.find((x) => x.id === id);
      state.sheet = { type: 'source', id, error: '', fields: s ? { name: s.name, path: s.path, extensions: s.extensions.join(', '), intervalMinutes: s.intervalMinutes, enabled: s.enabled, convertMode: s.convertMode }
        : { name: '', path: '', extensions: '', intervalMinutes: 30, enabled: true, convertMode: 'fast' } };
    },
    model: (id) => {
      const m = state.models.find((x) => x.id === id);
      state.sheet = { type: 'model', id, error: '', hasKey: m?.hasKey ?? false, fields: m ? { name: m.name, baseUrl: m.baseUrl, model: m.model, apiKeyHeader: m.apiKeyHeader, concurrency: m.concurrency }
        : { name: '', baseUrl: '', model: '', apiKeyHeader: 'Authorization', concurrency: 2 } };
    },
    'source-remove': () => removeSetting('sources', '資料來源'),
    'model-remove': () => removeSetting('models', '模型端點'),
    'model-test': async (id) => {
      state.modelTests[id] = 'testing'; render();
      const done = await run(() => api('POST', `/api/admin/models/${id}/test`));
      if (done) state.modelTests[id] = done.result; else delete state.modelTests[id];
    },
    docs: (id) => { state.sheet = { type: 'docs', id, status: '', docs: null, total: 0 }; loadDocs(); },
    'docs-filter': (status) => { state.sheet.status = status; state.sheet.docs = null; loadDocs(); },
    'access-scope': (scope) => { readAccessForm(); state.sheet.scope = scope; state.sheet.error = ''; },
  };
  function loadDocs() {
    const sheet = state.sheet;
    run(async () => {
      const got = await api('GET', `/api/admin/sources/${sheet.id}/docs?status=${sheet.status}`);
      sheet.docs = got.docs; sheet.total = got.total;
      if (state.sheet === sheet) renderLayer();
    });
  }
  /** 移除按兩次才生效：第一次只把按鈕換成確認的字樣。 */
  async function removeSetting(kind, label) {
    const s = state.sheet;
    if (!s.confirming) { s.confirming = true; s.error = `再按一次「移除」就會移除這個${label}。${kind === 'sources' ? '已經取回的原始檔會留著。' : ''}`; return; }
    try { await api('DELETE', `/api/admin/${kind}/${s.id}`); state.sheet = null; await loadAdmin(); toast(`已移除${label}`); } catch (e) { s.error = e.message; }
  }
  /** 資料來源與模型端點的表單：新增或修改後關閉；失敗時把原因留在表單裡。 */
  async function submitSetting(form, kind) {
    const s = state.sheet;
    const f = Object.fromEntries(new FormData(form));
    if (kind === 'sources') { f.enabled = form.enabled.checked; f.convertMode = form.querySelector('#mode-choice [aria-pressed="true"]').dataset.arg; }
    s.fields = { ...f }; s.confirming = false;
    try {
      await api(s.id ? 'PUT' : 'POST', `/api/admin/${kind}${s.id ? `/${s.id}` : ''}`, f);
      state.sheet = null; await loadAdmin(); toast('已儲存');
    } catch (e) { s.error = e.message; }
    render();
  }
  function readAccessForm() {
    const form = document.getElementById('access-form'), s = state.sheet;
    if (!form || s?.type !== 'access') return;
    if (s.scope === 'departments') s.departments = [...form.querySelectorAll('input[name="dept"]:checked')].map((i) => i.value);
    if (s.scope === 'users') s.users = form.querySelector('input[name="users"]').value.split(/[,，\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  }
  document.addEventListener('click', async (ev) => {
    const go = ev.target.closest('[data-go]');
    if (go) { await acts.go(go.dataset.go); return render(); }
    if (ev.target.closest('#theme')) {
      const dark = getComputedStyle(document.documentElement).colorScheme.includes('dark');
      document.documentElement.dataset.theme = dark ? 'light' : 'dark';
      return;
    }
    const el = ev.target.closest('[data-act]');
    if (el) { if ((await acts[el.dataset.act](el.dataset.arg, el)) !== false) render(); return; }
    if (ev.target.matches('[data-overlay]')) { acts.close(); render(); }
  });
  document.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (ev.target.id === 'auth-form') return submitAuth(ev.target);
    if (ev.target.id === 'proposal-form') {
      readProposalForm();
      const s = state.sheet;
      try {
        await api('POST', `/api/admin/pipeline/proposals/${s.id}/${s.mode}`, s.mode === 'approve' ? s.fields : s.mode === 'assign' ? { kb: s.kb } : undefined);
        state.sheet = null; await loadAdmin(); state.kbs = (await api('GET', '/api/kbs')).kbs;
        toast(s.mode === 'approve' ? '已建立知識庫' : s.mode === 'assign' ? '已改放到既有知識庫' : '已決定不收');
      } catch (e) { s.error = e.message; }
      return render();
    }
    if (ev.target.id === 'source-form') return submitSetting(ev.target, 'sources');
    if (ev.target.id === 'model-form') return submitSetting(ev.target, 'models');
    if (ev.target.id === 'dept-form') {
      const departments = ev.target.departments.value.split('\n').map((x) => x.trim()).filter(Boolean);
      const saved = await run(() => api('PUT', '/api/admin/departments', { departments }));
      if (saved) { state.status.departments = saved.departments; toast('已儲存部門清單'); render(); }
      return;
    }
    if (ev.target.id === 'access-form') {
      readAccessForm();
      const s = state.sheet;
      try {
        await api('PUT', `/api/admin/kbs/${encodeURIComponent(s.name)}/access`, { scope: s.scope, departments: s.departments, users: s.users });
        state.sheet = null; await loadAdmin(); toast('已儲存');
      } catch (e) { s.error = e.message; }
      render();
    }
  });
  document.addEventListener('change', async (ev) => {
    const el = ev.target.closest('[data-change]');
    if (!el) return;
    if (el.dataset.change === 'toggle') entryOf(el.dataset.arg).on = el.checked;
    if (el.dataset.change === 'group-toggle') state.sheet.group.items.forEach((e) => { e.on = el.checked; });
    await Promise.all([saveMine(), new Promise((r) => setTimeout(r, 240))]); // 等開關的動畫走完再重畫
    render();
  });
  document.addEventListener('input', (ev) => {
    if (ev.target.id === 'ask') state.draft = ev.target.value;
    if (ev.target.id === 'q') { state.q = ev.target.value; document.getElementById('market-body').innerHTML = marketBody(); }
  });
  document.addEventListener('focusout', async (ev) => {
    if (ev.target.id !== 'group-name' || state.sheet?.type !== 'group') return;
    const name = ev.target.value.trim();
    if (!name) { ev.target.value = state.sheet.group.name; return; }
    if (name !== state.sheet.group.name) { state.sheet.group.name = name; await saveMine(); }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && state.sheet) { acts.close(); render(); }
    if (ev.key === 'Enter' && ev.target.id === 'group-name') ev.target.blur();
    // 輸入框：Enter 送出，Shift+Enter 換行；選字中的 Enter 不算
    if (ev.key === 'Enter' && ev.target.id === 'ask' && !ev.shiftKey && !ev.isComposing) { ev.preventDefault(); document.getElementById('send').click(); }
  });

  /* 拖曳：知識庫拖到知識庫上建立群組，拖到群組上加入，從群組視窗拖到外面移出 */
  let dragId = null;
  const dropTarget = (ev) => ev.target.closest('[data-drop-kb],[data-drop-group]');
  document.addEventListener('dragstart', (ev) => {
    const t = ev.target.closest?.('[data-drag]');
    if (!t) return;
    dragId = t.dataset.drag; ev.dataTransfer.setData('text/plain', dragId); ev.dataTransfer.effectAllowed = 'move';
    setTimeout(() => t.classList.add('dragging'));
  });
  document.addEventListener('dragend', () => { dragId = null; document.querySelectorAll('.dragging,.drop-on').forEach((e) => e.classList.remove('dragging', 'drop-on')); });
  document.addEventListener('dragover', (ev) => {
    if (!dragId) return;
    const t = dropTarget(ev);
    document.querySelectorAll('.drop-on').forEach((e) => e !== t && e.classList.remove('drop-on'));
    if (t && t.dataset.dropKb !== dragId) { ev.preventDefault(); t.classList.add('drop-on'); }
    else if (ev.target.matches('[data-overlay]') && groupOf(dragId)) ev.preventDefault();
  });
  document.addEventListener('drop', async (ev) => {
    if (!dragId) return;
    const id = dragId, t = dropTarget(ev);
    if (t && t.dataset.dropKb && t.dataset.dropKb !== id) {
      ev.preventDefault();
      const target = state.mine.find((m) => m.type === 'kb' && m.id === t.dataset.dropKb);
      const moved = takeOut(id);
      const group = { type: 'group', name: '新群組', items: [{ id: target.id, on: target.on }, { id, on: moved.on }] };
      state.mine.splice(state.mine.indexOf(target), 1, group);
      await saveMine();
      state.sheet = { type: 'group', group: state.mine.find((m) => m.type === 'group' && m.items.some((e) => e.id === id)) };
      render();
      const name = document.getElementById('group-name'); name.focus(); name.select();
    } else if (t && t.dataset.dropGroup) {
      ev.preventDefault();
      const group = state.mine[+t.dataset.dropGroup];
      const moved = takeOut(id);
      group.items.push({ id, on: moved.on });
      await saveMine(); render(); toast(`已放進「${group.name}」`);
    } else if (ev.target.matches('[data-overlay]') && groupOf(id)) {
      ev.preventDefault();
      const moved = takeOut(id);
      state.mine.push({ type: 'kb', id, on: moved.on });
      state.sheet = null;
      await saveMine(); render(); toast(`已把「${kbOf(id).title}」移出群組`);
    }
  });

  /* ---------- 啟動 ---------- */
  (async () => {
    try {
      await loadStatus();
      try { state.me = (await api('GET', '/api/me')).user; } catch (e) { if (e.status !== 401) throw e; }
      if (state.me) { await loadData(); state.view = state.mine.length ? 'chat' : 'market'; }
      render();
    } catch (e) {
      main.innerHTML = `<div class="auth"><div class="auth-card glass"><h1>連不上伺服器</h1><p>${esc(e.message)}</p><p style="margin-top:10px">確認後端已經啟動，再重新整理這一頁。</p></div></div>`;
    }
  })();
})();
