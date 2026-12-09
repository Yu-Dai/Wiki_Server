/* 前端：登入、探索、我的知識庫、管理（帳號與知識庫可見範圍）已接上後端 API。對話、資料來源、處理進度尚未製作。 */
(() => {
  const main = document.getElementById('main');
  const layer = document.getElementById('layer');
  const nav = document.getElementById('nav');
  const state = {
    me: null, status: null, authMode: 'login', authError: '', authNote: '',
    view: 'market', dept: 'all', q: '', adminTab: 'users', sheet: null,
    kbs: [], mine: [], users: [], adminKbs: [], problems: [],
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ic = (name) => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const kbOf = (id) => state.kbs.find((k) => k.name === id);
  const deptLabel = (d) => d || '沒有填部門';
  const levelLabel = (l) => ({ public: '公開', internal: '內部', confidential: '機密' }[l] ?? l);
  const day = (iso) => (iso ? iso.slice(0, 10) : '');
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
    const [kbs, lib] = await Promise.all([api('GET', '/api/kbs'), api('GET', '/api/library')]);
    state.kbs = kbs.kbs; state.mine = lib.items;
    if (state.me.role === 'admin') await loadAdmin();
  }
  async function loadAdmin() {
    const [users, kbs, status] = await Promise.all([api('GET', '/api/admin/users'), api('GET', '/api/admin/kbs'), api('GET', '/api/status')]);
    state.users = users.users; state.adminKbs = kbs.kbs; state.problems = kbs.problems; state.status = status;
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
      state.view = state.mine.length ? 'mine' : 'market';
    } catch (e) { state.authError = e.message; }
    render();
  }

  /* ---------- 對話（尚未製作） ---------- */
  function viewChat() {
    const n = enabledCount();
    return `<div class="view"><div class="empty glass" style="margin-top:8vh"><h1 style="font-size:28px;font-weight:600;color:var(--ink)">對話功能還在製作</h1>
      <p style="margin-top:10px">問答會在下一個階段接上。現在可以先到「探索」挑知識庫，在「我的知識庫」整理成群組。</p>
      <p style="margin-top:6px">你目前啟用了 ${n} 個知識庫。</p>
      <div class="acts" style="justify-content:center"><button class="btn primary" data-act="go" data-arg="market">去探索知識庫</button></div></div></div>`;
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
  const adminLater = (what) => `<section class="panel glass"><h2>${what}</h2><p class="hint">這個部分還在製作，會在之後的階段接上。</p></section>`;
  function viewAdmin() {
    if (state.me.role !== 'admin') return '<div class="view"><div class="empty glass">這一頁只有管理員可以使用。</div></div>';
    const tabs = [['users', '帳號'], ['kbs', '知識庫'], ['sources', '資料來源'], ['pipeline', '處理進度'], ['models', '模型']];
    const body = { users: adminUsers, kbs: adminKbs, sources: () => adminLater('資料來源'), pipeline: () => adminLater('處理進度'), models: () => adminLater('模型') }[state.adminTab]();
    return `<div class="view"><div class="view-head"><div><h1>管理</h1><p>審核帳號，決定每個知識庫誰看得到。</p></div>
      <div class="pills glass" role="group" aria-label="管理分頁">${tabs.map(([id, name]) =>
        `<button data-act="admin-tab" data-arg="${id}" aria-pressed="${state.adminTab === id}">${name}</button>`).join('')}</div></div>${body}</div>`;
  }

  /* ---------- 浮層 ---------- */
  const closeX = `<button class="sheet-x" data-act="close" aria-label="關閉">${ic('x')}</button>`;
  function sheetKb(s) {
    const kb = kbOf(s.id), mine = entryOf(s.id), g = groupOf(s.id);
    const hist = s.history === null ? '<p class="hint">正在讀取更新紀錄。</p>'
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
  function renderLayer() {
    const s = state.sheet;
    if (!s) { layer.innerHTML = ''; return; }
    const html = s.type === 'kb' ? sheetKb(s) : s.type === 'group' ? sheetGroup(s.group) : sheetAccess(s);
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
      const sheet = { type: 'kb', id, history: null, back: state.sheet?.type === 'group' ? state.sheet : null };
      state.sheet = sheet;
      run(async () => { sheet.history = (await api('GET', `/api/kbs/${encodeURIComponent(id)}`)).kb.history; if (state.sheet === sheet) renderLayer(); });
    },
    group: (i) => { state.sheet = { type: 'group', group: state.mine[+i] }; },
    close: () => { const back = state.sheet?.back; state.sheet = back && state.mine.includes(back.group) ? back : null; },
    add: async (id) => { state.mine.push({ type: 'kb', id, on: true }); await saveMine(); toast(`已加入「${kbOf(id).title}」`); },
    remove: async (id) => { takeOut(id); state.sheet = null; await saveMine(); toast(`已移除「${kbOf(id).title}」`); },
    ungroup: async (id) => { const e = takeOut(id); state.mine.push({ type: 'kb', id, on: e.on }); state.sheet = null; await saveMine(); },
    dissolve: async () => { const g = state.sheet.group; state.mine.splice(state.mine.indexOf(g), 1, ...g.items.map((e) => ({ type: 'kb', ...e }))); state.sheet = null; await saveMine(); },
    'admin-tab': (t) => { state.adminTab = t; },
    review: async (arg) => {
      const [account, decision] = arg.split(':');
      const done = await run(() => api('POST', `/api/admin/users/${encodeURIComponent(account)}/${decision}`, {}));
      if (done) toast(decision === 'approve' ? `已核准 ${done.user.name}` : `已拒絕 ${done.user.name} 的申請`);
      await run(loadAdmin);
    },
    access: (name) => { const a = state.adminKbs.find((k) => k.name === name).access; state.sheet = { type: 'access', name, scope: a.scope, departments: [...a.departments], users: [...a.users], error: '' }; },
    'access-scope': (scope) => { readAccessForm(); state.sheet.scope = scope; state.sheet.error = ''; },
  };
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
      if (state.me) { await loadData(); state.view = state.mine.length ? 'mine' : 'market'; }
      render();
    } catch (e) {
      main.innerHTML = `<div class="auth"><div class="auth-card glass"><h1>連不上伺服器</h1><p>${esc(e.message)}</p><p style="margin-top:10px">確認後端已經啟動，再重新整理這一頁。</p></div></div>`;
    }
  })();
})();
