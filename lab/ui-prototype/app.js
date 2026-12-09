/* 介面原型：全部是假資料與假互動，重新整理就還原。 */
(() => {
  const D = window.MOCK;
  const main = document.getElementById('main');
  const layer = document.getElementById('layer');
  const state = { view: 'chat', dept: 'all', q: '', session: 's1', adminTab: 'pipeline', sheet: null, sourceType: '網路資料夾' };

  const kbOf = (id) => D.kbs.find((k) => k.id === id);
  const deptName = (id) => D.departments.find((d) => d.id === id).name;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const ic = (name) => `<svg class="ic" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const appIcon = (kb, cls = '') => `<span class="app-icon ${cls}" style="--tone:${kb.tone}" aria-hidden="true"><svg><use href="#g-${kb.glyph}"/></svg></span>`;
  const sw = (act, arg, on, label) => `<label class="sw"><input class="sw-in" type="checkbox" data-change="${act}" data-arg="${arg}" ${on ? 'checked' : ''} aria-label="${esc(label)}"><span class="sw-track"></span></label>`;

  /* ---------- 我的知識庫的資料操作 ---------- */
  const flatMine = () => D.mine.flatMap((m) => (m.type === 'kb' ? [m] : m.items));
  const entryOf = (id) => flatMine().find((e) => e.id === id);
  const groupOf = (id) => D.mine.find((m) => m.type === 'group' && m.items.some((e) => e.id === id));
  function takeOut(id) {
    const g = groupOf(id);
    if (g) {
      const e = g.items.splice(g.items.findIndex((x) => x.id === id), 1)[0];
      if (g.items.length === 0) D.mine.splice(D.mine.indexOf(g), 1);
      return e;
    }
    const i = D.mine.findIndex((m) => m.type === 'kb' && m.id === id);
    return i < 0 ? null : D.mine.splice(i, 1)[0];
  }
  const enabled = () => flatMine().filter((e) => e.on).map((e) => kbOf(e.id));

  /* ---------- 對話 ---------- */
  function scopeChip() {
    const on = enabled();
    const stack = on.slice(0, 5).map((k) => appIcon(k)).join('');
    const text = on.length ? `會查詢 ${on.length} 個知識庫` : '還沒有啟用任何知識庫';
    return `<button class="scope" data-act="go" data-arg="mine"><span class="stack">${stack}</span>${text}</button>`;
  }
  function composer() {
    return `<div class="composer glass">
      <textarea id="ask" rows="2" placeholder="問任何問題，我會到你啟用的知識庫裡找答案" aria-label="輸入問題"></textarea>
      <div class="composer-foot">${scopeChip()}
        <button class="send" data-act="send" aria-label="送出問題">${ic('up')}</button></div></div>`;
  }
  function message(m) {
    if (m.role === 'user') return `<div class="msg user">${esc(m.text)}</div>`;
    if (m.working) return `<div class="msg ai"><div class="working"><i></i>${esc(m.working)}</div></div>`;
    const pages = (m.pages || []).map((p) => `<span class="page-chip">${appIcon(kbOf(p.kb))}${esc(p.page)}</span>`).join('');
    const files = (m.files || []).map((f) => `<div class="file glass"><span class="file-ic">${ic('file')}</span>
      <div><b>${esc(f.name)}</b><span>${esc(kbOf(f.kb).title)}　${esc(f.size)}</span></div>
      <button class="btn small" data-act="toast" data-arg="原型：這裡會下載原始檔 ${esc(f.name)}">${ic('down')}下載原檔</button></div>`).join('');
    return `<div class="msg ai">${esc(m.text)}<div class="cites">
      ${pages ? `<h4>依據的知識頁</h4><div class="cite-row">${pages}</div>` : ''}
      ${files ? `<h4>原始文件</h4><div class="cite-row">${files}</div>` : ''}</div></div>`;
  }
  function sessionList() {
    return D.sessions.map((s) => `<div class="sess" aria-current="${s.id === state.session}">
      <button class="sess-open" data-act="session" data-arg="${s.id}"><b>${esc(s.title)}</b><span>${esc(s.when)}</span></button>
      <button class="sess-del" data-act="del-session" data-arg="${s.id}" aria-label="刪除對話：${esc(s.title)}">${ic('trash')}</button></div>`).join('')
      || '<p class="hint">還沒有對話紀錄。</p>';
  }
  function sheetSessions() {
    return `<div class="sheet glass" role="dialog" aria-modal="true" aria-label="對話紀錄">
      <button class="sheet-x" data-act="close" aria-label="關閉">${ic('x')}</button>
      <h2 style="font-size:23px;font-weight:600;margin-bottom:14px">對話紀錄</h2>${sessionList()}</div>`;
  }
  function viewChat() {
    const cur = D.sessions.find((s) => s.id === state.session);
    const list = sessionList();
    const body = cur && cur.messages.length
      ? `<div class="msgs">${cur.messages.map(message).join('')}</div>${composer()}`
      : `<div class="talk-empty"><h1>想查什麼？</h1>${composer()}</div>`;
    return `<div class="chat"><aside class="sessions glass" aria-label="對話紀錄">
      <button class="btn" data-act="new-session">${ic('plus')}新對話</button>${list}</aside>
      <section class="talk"><div class="chat-bar"><button class="btn small" data-act="sessions">${ic('chat')}對話紀錄</button>
        <button class="btn small" data-act="new-session">${ic('plus')}新對話</button></div>${body}</section></div>`;
  }
  function send() {
    const box = document.getElementById('ask');
    const text = box.value.trim();
    if (!text) return;
    let cur = D.sessions.find((s) => s.id === state.session);
    if (!cur) { cur = { id: 's' + Date.now(), title: '', when: '剛剛', messages: [] }; D.sessions.unshift(cur); state.session = cur.id; }
    if (!cur.messages.length) cur.title = text.slice(0, 18);
    const on = enabled();
    const reply = { role: 'ai', working: on.length ? '正在查詢知識庫' : '' };
    cur.messages.push({ role: 'user', text }, reply);
    const finish = () => {
      delete reply.working;
      if (!on.length) reply.text = '你目前沒有啟用任何知識庫，所以我沒有地方可以查。到「我的知識庫」打開幾個再問一次。';
      else {
        reply.text = '這是原型的示範回答。正式版會在這裡寫出從知識庫查到的內容，並標出依據。';
        reply.pages = [{ kb: on[0].id, page: '示範頁面' }];
        reply.files = [{ name: 'example-source.pdf', kb: on[0].id, size: '1.1 MB' }];
      }
      if (state.view === 'chat') render();
    };
    render();
    if (!on.length) return finish();
    setTimeout(() => { reply.working = '模型正在閱讀查到的內容'; if (state.view === 'chat') render(); }, 900);
    setTimeout(finish, 2000);
  }

  /* ---------- 探索 ---------- */
  function kbTile(kb, extra = '') {
    const mine = entryOf(kb.id);
    return `<button class="tile" data-act="kb" data-arg="${kb.id}" ${extra}>${appIcon(kb)}
      ${mine ? `<span class="badge" aria-label="已加入我的知識庫">${ic('tick')}</span>` : ''}
      <span class="tile-name">${esc(kb.title)}</span></button>`;
  }
  function marketBody() {
    const q = state.q.trim().toLowerCase();
    const depts = D.departments.filter((d) => state.dept === 'all' || d.id === state.dept);
    const html = depts.map((d) => {
      const kbs = D.kbs.filter((k) => k.dept === d.id && (!q || (k.title + k.desc + k.category).toLowerCase().includes(q)));
      if (!kbs.length) return '';
      const cats = [...new Set(kbs.map((k) => k.category))];
      return `<section class="dept"><h2>${esc(d.name)}</h2>${cats.map((c) => `<div class="shelf glass"><h3>${esc(c)}</h3>
        <div class="tiles">${kbs.filter((k) => k.category === c).map((k) => kbTile(k)).join('')}</div></div>`).join('')}</section>`;
    }).join('');
    return html || `<div class="empty glass">找不到符合「${esc(state.q)}」的知識庫。換個關鍵字，或選「全部」再找一次。</div>`;
  }
  function viewMarket() {
    const pills = [{ id: 'all', name: '全部' }, ...D.departments].map((d) =>
      `<button data-act="dept" data-arg="${d.id}" aria-pressed="${state.dept === d.id}">${esc(d.name)}</button>`).join('');
    return `<div class="view"><div class="view-head"><div><h1>探索知識庫</h1><p>各部門整理好的知識庫。挑喜歡的加入，就能在對話裡查詢。</p></div>
      <label class="field glass">${ic('search')}<input id="q" type="search" placeholder="搜尋知識庫" value="${esc(state.q)}" aria-label="搜尋知識庫"></label></div>
      <div class="pills glass" role="group" aria-label="依部門篩選" style="width:fit-content">${pills}</div>
      <div id="market-body">${marketBody()}</div></div>`;
  }

  /* ---------- 我的知識庫 ---------- */
  function viewMine() {
    const tiles = D.mine.map((m) => {
      if (m.type === 'kb') {
        const kb = kbOf(m.id);
        return `<button class="tile ${m.on ? '' : 'off'}" draggable="true" data-drag="${kb.id}" data-drop-kb="${kb.id}" data-act="kb" data-arg="${kb.id}">
          ${appIcon(kb)}<span class="tile-name">${esc(kb.title)}</span>${m.on ? '' : '<span class="tile-sub">已關閉</span>'}</button>`;
      }
      const gi = D.mine.indexOf(m);
      const on = m.items.filter((e) => e.on).length;
      return `<button class="tile" data-drop-group="${gi}" data-act="group" data-arg="${gi}">
        <span class="folder glass">${m.items.slice(0, 4).map((e) => appIcon(kbOf(e.id), e.on ? '' : 'dim')).join('')}</span>
        <span class="tile-name">${esc(m.name)}</span><span class="tile-sub">啟用 ${on} / ${m.items.length}</span></button>`;
    }).join('');
    const body = D.mine.length ? `<div class="shelf glass"><div class="tiles">${tiles}</div></div>
      <p class="hint">把一個知識庫拖到另一個上面，就會變成群組。點開群組可以整組啟用或關閉。</p>`
      : `<div class="empty glass">你還沒有加入任何知識庫。<div class="acts" style="justify-content:center"><button class="btn primary" data-act="go" data-arg="market">去探索知識庫</button></div></div>`;
    return `<div class="view"><div class="view-head"><div><h1>我的知識庫</h1><p>啟用的知識庫才會在對話裡被查詢。目前啟用 ${enabled().length} 個。</p></div>
      <button class="btn" data-act="go" data-arg="market">${ic('plus')}加入更多</button></div>${body}</div>`;
  }

  /* ---------- 管理 ---------- */
  function adminPipeline() {
    const a = D.admin;
    const stages = a.stages.map((s) => `<div class="stage ${s.name === '等待批准' ? 'hold' : ''} ${s.n ? '' : 'zero'}"><b>${s.n}</b><span>${s.name}</span></div>`).join('');
    const need = (a.proposal ? 1 : 0) + a.failed.length;
    const p = a.proposal;
    const prop = p ? `<div class="card prop"><span class="app-icon" aria-hidden="true"><svg><use href="#g-pulse"/></svg></span><div>
      <span class="tag warn">建議建立新的知識庫</span><h3 style="margin-top:8px">${esc(p.title)}</h3>
      <p class="muted" style="margin-top:4px">${esc(p.why)}</p>
      <dl><dt>代號</dt><dd class="mono">${esc(p.name)}</dd><dt>描述</dt><dd>${esc(p.desc)}</dd>
      <dt>部門與分類</dt><dd>${esc(p.dept)}　${esc(p.category)}</dd><dt>機密等級</dt><dd>${esc(p.level)}</dd>
      <dt>等待中的文件</dt><dd>${p.waiting} 份，例如 <span class="mono">${p.samples.map(esc).join('、')}</span></dd></dl>
      <div class="acts"><button class="btn primary small" data-act="approve">批准並建立</button>
      <button class="btn small" data-act="toast" data-arg="原型：這裡會讓你修改提案的欄位">修改後再批准</button>
      <button class="btn small" data-act="toast" data-arg="原型：這裡會讓你選一個既有的知識庫">改放到既有知識庫</button></div></div></div>` : '';
    const failed = a.failed.map((f, i) => `<div class="card fail"><div class="fail-main"><b class="mono">${esc(f.file)}</b>
      <p>在「${esc(f.stage)}」沒有成功：${esc(f.reason)}</p></div><span class="tag bad">沒有成功</span>
      <button class="btn small" data-act="resume" data-arg="${i}">${esc(f.resume)}</button></div>`).join('');
    const queues = a.queues.map((q) => { const kb = kbOf(q.kb); return `<div class="q">${appIcon(kb)}<div>
      <div class="q-name">${esc(kb.title)}<small>${esc(q.actor)}：<span class="mono">${esc(q.now)}</span>${q.elapsed ? '　已經 ' + esc(q.elapsed) : ''}</small></div>
      <div class="bar"><i style="width:${Math.round(q.done / q.total * 100)}%"></i></div></div><span class="q-num">${q.done} / ${q.total}</span></div>`; }).join('');
    return `<section class="panel glass"><h2>文件現在在哪一步</h2><div class="stages">${stages}</div></section>
      <section class="panel glass"><h2>需要你處理 ${need ? `<span class="count">${need}</span>` : ''}</h2>
      ${need ? `<div class="need">${prop}${failed}</div>` : '<p class="hint">目前沒有需要你處理的項目。</p>'}</section>
      <section class="panel glass"><h2>正在整理的知識庫</h2>${queues}</section>`;
  }
  function adminSources() {
    const rows = D.admin.sources.map((s) => `<div class="line"><span class="tag">${esc(s.type)}</span><div><b>${esc(s.name)}</b><small>${s.files} 份文件</small></div>
      <div class="where mono">${esc(s.where)}</div>
      <div style="text-align:right"><span class="tag ${s.state}">${s.state === 'ok' ? '正常' : '需要處理'}</span><small>${esc(s.every)}，上次 ${esc(s.last)}</small></div></div>`).join('');
    return `<section class="panel glass"><h2 style="justify-content:space-between">監看中的資料來源
      <button class="btn primary small" data-act="new-source">${ic('plus')}新增來源</button></h2><div class="list">${rows}</div></section>`;
  }
  function adminModels() {
    const rows = D.admin.models.map((m) => `<div class="line"><b>${esc(m.name)}</b><div class="mono">${esc(m.model)}<small>${esc(m.use)}</small></div>
      <div class="where mono">${esc(m.url)}<small>金鑰標頭 ${esc(m.header)}</small></div>
      <div style="text-align:right"><span class="tag">同時 ${m.parallel} 個請求</span></div></div>`).join('');
    return `<section class="panel glass"><h2 style="justify-content:space-between">模型端點
      <button class="btn small" data-act="toast" data-arg="原型：這裡會測試每個端點的連線">測試連線</button></h2><div class="list">${rows}</div></section>`;
  }
  function adminUsers() {
    const pend = D.admin.pending.map((u, i) => `<div class="line"><span class="tag warn">等待審核</span><div><b>${esc(u.name)}</b><small class="mono">${esc(u.account)}</small></div>
      <div class="where">${esc(u.dept)}<small>${esc(u.when)} 申請</small></div>
      <div class="acts" style="margin:0"><button class="btn primary small" data-act="allow-user" data-arg="${i}">核准</button><button class="btn small danger" data-act="deny-user" data-arg="${i}">拒絕</button></div></div>`).join('');
    const users = D.admin.users.map((u) => `<div class="line"><span class="tag ${u.role === '管理員' ? 'ok' : ''}">${esc(u.role)}</span><div><b>${esc(u.name)}</b><small class="mono">${esc(u.account)}</small></div>
      <div class="where">${esc(u.dept)}</div><span></span></div>`).join('');
    return `<section class="panel glass"><h2>申請中的帳號 ${D.admin.pending.length ? `<span class="count">${D.admin.pending.length}</span>` : ''}</h2>
      <div class="list">${pend || '<p class="hint">沒有等待審核的申請。</p>'}</div></section>
      <section class="panel glass"><h2>已啟用的帳號</h2><div class="list">${users}</div></section>`;
  }
  function viewAdmin() {
    const tabs = [['pipeline', '處理進度'], ['sources', '資料來源'], ['models', '模型'], ['users', '帳號']];
    const body = { pipeline: adminPipeline, sources: adminSources, models: adminModels, users: adminUsers }[state.adminTab]();
    return `<div class="view"><div class="view-head"><div><h1>管理</h1><p>設定要監看的資料來源，看文件整理到哪裡，處理需要人決定的事。</p></div>
      <div class="pills glass" role="group" aria-label="管理分頁">${tabs.map(([id, name]) =>
        `<button data-act="admin-tab" data-arg="${id}" aria-pressed="${state.adminTab === id}">${name}</button>`).join('')}</div></div>${body}</div>`;
  }

  /* ---------- 浮層 ---------- */
  function sheetKb(id) {
    const kb = kbOf(id), mine = entryOf(id), g = groupOf(id);
    const hist = kb.history.map((h) => `<li><time>${h.date}</time><p>${esc(h.text)}</p><div class="delta">
      ${h.added ? `<span class="tag ok">新增 ${h.added} 頁</span>` : ''}${h.changed ? `<span class="tag">修改 ${h.changed} 頁</span>` : ''}</div></li>`).join('');
    const mineRows = mine ? `<div class="row-sw"><div><b>在對話中查詢</b><div class="faint" style="font-size:13px">關閉後仍留在我的知識庫，只是不會被查詢。</div></div>
      ${sw('toggle', id, mine.on, '在對話中查詢 ' + kb.title)}</div>` : '';
    return `<div class="sheet glass" role="dialog" aria-modal="true" aria-label="${esc(kb.title)}">
      <button class="sheet-x" data-act="close" aria-label="關閉">${ic('x')}</button>
      <div class="kb-top">${appIcon(kb)}<div><h2>${esc(kb.title)}</h2><div class="tags">
        <span class="tag">${esc(deptName(kb.dept))}</span><span class="tag">${esc(kb.category)}</span><span class="tag">${esc(kb.level)}</span></div></div></div>
      <p class="kb-desc">${esc(kb.desc)}</p>
      <div class="stats"><div><b>${kb.pages}</b><span>知識頁</span></div><div><b>${kb.sources}</b><span>原始文件</span></div>
        <div><b>${kb.history[0].date.slice(5).replace('-', '/')}</b><span>最近更新</span></div></div>
      ${mineRows}<h3>更新紀錄</h3><ul class="hist">${hist}</ul>
      <div class="sheet-actions">${mine
        ? `<button class="btn danger" data-act="remove" data-arg="${id}">從我的知識庫移除</button>${g ? `<button class="btn" data-act="ungroup" data-arg="${id}">移出「${esc(g.name)}」</button>` : ''}`
        : `<button class="btn primary" data-act="add" data-arg="${id}">${ic('plus')}加入我的知識庫</button>`}</div></div>`;
  }
  function sheetGroup(g) {
    const anyOn = g.items.some((e) => e.on);
    const tiles = g.items.map((e) => { const kb = kbOf(e.id); return `<button class="tile ${e.on ? '' : 'off'}" draggable="true" data-drag="${kb.id}" data-act="kb" data-arg="${kb.id}">
      ${appIcon(kb)}<span class="tile-name">${esc(kb.title)}</span>${e.on ? '' : '<span class="tile-sub">已關閉</span>'}</button>`; }).join('');
    return `<div class="sheet wide glass" role="dialog" aria-modal="true" aria-label="群組">
      <button class="sheet-x" data-act="close" aria-label="關閉">${ic('x')}</button>
      <input class="group-name" id="group-name" value="${esc(g.name)}" aria-label="群組名稱">
      <div class="row-sw"><div><b>整組啟用</b><div class="faint" style="font-size:13px">一次打開或關閉這個群組裡的 ${g.items.length} 個知識庫。</div></div>
        ${sw('group-toggle', '', anyOn, '整組啟用')}</div>
      <div class="group-grid"><div class="tiles">${tiles}</div></div>
      <p class="hint">點一個知識庫可以單獨開關。把它拖到這個視窗外面，就會移出群組。</p>
      <div class="sheet-actions"><button class="btn danger" data-act="dissolve">解散群組</button></div></div>`;
  }
  function sheetSource() {
    const types = ['網路資料夾', 'SharePoint', 'Jira', 'SVN', 'Bitbucket'];
    const hint = { '網路資料夾': '\\\\fileserver\\share\\docs', SharePoint: 'https://sp.sam.local/sites/…', Jira: 'project = FW AND status = Closed', SVN: 'svn://svn.sam.local/…/trunk', Bitbucket: 'ssh://git@bitbucket.sam.local/…' }[state.sourceType];
    return `<div class="sheet glass" role="dialog" aria-modal="true" aria-label="新增資料來源">
      <button class="sheet-x" data-act="close" aria-label="關閉">${ic('x')}</button><h2 style="font-size:23px;font-weight:600">新增資料來源</h2>
      <div class="form"><div><div class="muted" style="font-size:13px;margin-bottom:6px">類型</div><div class="choice">${types.map((t) =>
        `<button data-act="source-type" data-arg="${t}" aria-pressed="${state.sourceType === t}">${t}</button>`).join('')}</div></div>
      <label>名稱<input placeholder="例如：韌體部共用文件"></label>
      <label>${state.sourceType === 'Jira' ? '查詢條件' : '位置'}<input class="mono" placeholder="${esc(hint)}"></label>
      <label>多久檢查一次<input value="每 30 分鐘"></label></div>
      <p class="hint">儲存後會先掃描一次並列出找到幾份文件，你確認後才開始整理。</p>
      <div class="sheet-actions"><button class="btn primary" data-act="save-source">儲存並掃描</button><button class="btn" data-act="close">取消</button></div></div>`;
  }
  function renderLayer() {
    const s = state.sheet;
    if (!s) { layer.innerHTML = ''; return; }
    const html = s.type === 'kb' ? sheetKb(s.id) : s.type === 'group' ? sheetGroup(s.group) : s.type === 'sessions' ? sheetSessions() : sheetSource();
    layer.innerHTML = `<div class="overlay" data-overlay>${html}</div>`;
  }

  function render() {
    document.querySelectorAll('[data-go]').forEach((b) => b.toggleAttribute('aria-current', false));
    const cur = document.querySelector(`[data-go="${state.view}"]`);
    if (cur) cur.setAttribute('aria-current', 'page');
    main.innerHTML = { chat: viewChat, market: viewMarket, mine: viewMine, admin: viewAdmin }[state.view]();
    renderLayer();
    const msgs = main.querySelector('.msgs');
    if (msgs) window.scrollTo(0, document.body.scrollHeight);
  }
  let toastTimer;
  function toast(text) {
    document.querySelectorAll('.toast').forEach((t) => t.remove());
    const el = document.createElement('div');
    el.className = 'toast glass'; el.setAttribute('role', 'status'); el.textContent = text;
    document.body.appendChild(el);
    clearTimeout(toastTimer); toastTimer = setTimeout(() => el.remove(), 2600);
  }

  /* ---------- 事件 ---------- */
  const acts = {
    go: (v) => { state.view = v; state.sheet = null; window.scrollTo(0, 0); },
    dept: (d) => { state.dept = d; },
    kb: (id) => { state.sheet = { type: 'kb', id, back: state.sheet && state.sheet.type === 'group' ? state.sheet : null }; },
    group: (i) => { state.sheet = { type: 'group', group: D.mine[+i] }; },
    close: () => { state.sheet = state.sheet && state.sheet.back && D.mine.includes(state.sheet.back.group) ? state.sheet.back : null; },
    add: (id) => { D.mine.push({ type: 'kb', id, on: true }); toast(`已加入「${kbOf(id).title}」`); },
    remove: (id) => { takeOut(id); state.sheet = null; toast(`已移除「${kbOf(id).title}」`); },
    ungroup: (id) => { const e = takeOut(id); D.mine.push({ type: 'kb', id, on: e.on }); state.sheet = null; },
    dissolve: () => { const g = state.sheet.group; D.mine.splice(D.mine.indexOf(g), 1, ...g.items.map((e) => ({ type: 'kb', ...e }))); state.sheet = null; },
    session: (id) => { state.session = id; state.sheet = null; },
    sessions: () => { state.sheet = { type: 'sessions' }; },
    'new-session': () => { state.session = null; state.sheet = null; },
    'del-session': (id) => { D.sessions.splice(D.sessions.findIndex((s) => s.id === id), 1); if (state.session === id) state.session = null; toast('已刪除對話'); },
    send,
    'admin-tab': (t) => { state.adminTab = t; },
    approve: () => { const p = D.admin.proposal; D.admin.proposal = null; D.admin.stages[4].n = 0; D.admin.stages[5].n += p.waiting; toast(`已建立「${p.title}」，${p.waiting} 份文件開始入庫`); },
    resume: (i) => { const f = D.admin.failed.splice(+i, 1)[0]; toast(`${f.file}：${f.resume}`); },
    'new-source': () => { state.sheet = { type: 'source' }; },
    'source-type': (t) => { state.sourceType = t; },
    'save-source': () => { state.sheet = null; toast('原型：這裡會開始第一次掃描'); },
    'allow-user': (i) => { const u = D.admin.pending.splice(+i, 1)[0]; D.admin.users.push({ ...u, role: '使用者' }); toast(`已核准 ${u.name}`); },
    'deny-user': (i) => { const u = D.admin.pending.splice(+i, 1)[0]; toast(`已拒絕 ${u.name} 的申請`); },
    toast: (t) => toast(t),
  };
  document.addEventListener('click', (ev) => {
    const go = ev.target.closest('[data-go]');
    if (go) { acts.go(go.dataset.go); return render(); }
    if (ev.target.closest('#theme')) {
      const dark = getComputedStyle(document.documentElement).colorScheme.includes('dark');
      document.documentElement.dataset.theme = dark ? 'light' : 'dark';
      return;
    }
    const el = ev.target.closest('[data-act]');
    if (el) { const r = acts[el.dataset.act](el.dataset.arg); if (el.dataset.act !== 'send' || r === undefined) render(); return; }
    if (ev.target.matches('[data-overlay]')) { acts.close(); render(); }
  });
  document.addEventListener('change', (ev) => {
    const el = ev.target.closest('[data-change]');
    if (!el) return;
    if (el.dataset.change === 'toggle') entryOf(el.dataset.arg).on = el.checked;
    if (el.dataset.change === 'group-toggle') state.sheet.group.items.forEach((e) => { e.on = el.checked; });
    setTimeout(render, 240); // 等開關的動畫走完再重畫
  });
  document.addEventListener('input', (ev) => {
    if (ev.target.id === 'q') { state.q = ev.target.value; document.getElementById('market-body').innerHTML = marketBody(); }
    if (ev.target.id === 'group-name') state.sheet.group.name = ev.target.value;
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && state.sheet) { acts.close(); render(); }
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing && ev.target.id === 'ask') { ev.preventDefault(); send(); }
  });

  /* 拖曳：知識庫拖到知識庫上建立群組，拖到群組上加入，從群組視窗拖到外面移出 */
  let dragId = null;
  const dropTarget = (ev) => ev.target.closest('[data-drop-kb],[data-drop-group]');
  document.addEventListener('dragstart', (ev) => {
    const t = ev.target.closest('[data-drag]');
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
  document.addEventListener('drop', (ev) => {
    if (!dragId) return;
    const id = dragId, t = dropTarget(ev);
    if (t && t.dataset.dropKb && t.dataset.dropKb !== id) {
      ev.preventDefault();
      const target = D.mine.find((m) => m.type === 'kb' && m.id === t.dataset.dropKb);
      const moved = takeOut(id);
      const group = { type: 'group', name: '新群組', items: [{ id: target.id, on: target.on }, { id, on: moved.on }] };
      D.mine.splice(D.mine.indexOf(target), 1, group);
      state.sheet = { type: 'group', group };
      render();
      const name = document.getElementById('group-name'); name.focus(); name.select();
    } else if (t && t.dataset.dropGroup) {
      ev.preventDefault();
      const group = D.mine[+t.dataset.dropGroup];
      const moved = takeOut(id);
      group.items.push({ id, on: moved.on });
      render(); toast(`已放進「${group.name}」`);
    } else if (ev.target.matches('[data-overlay]') && groupOf(id)) {
      ev.preventDefault();
      const moved = takeOut(id);
      D.mine.push({ type: 'kb', id, on: moved.on });
      if (!D.mine.includes(state.sheet.group)) state.sheet = null;
      render(); toast(`已把「${kbOf(id).title}」移出群組`);
    }
  });

  render();
})();
