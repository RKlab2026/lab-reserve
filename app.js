/*
 * Lab Reserve — 画面側（静的ページ）
 * サーバー（Apps Script）へ JSON を POST して動く。権限はすべてサーバーで再確認される。
 * 画面のボタン表示は便宜上のもので、セキュリティはサーバー側の検証に依存する。
 */
(function () {
  'use strict';

  const CFG = window.LAB_RESERVE_CONFIG || {};
  const DEMO = window.LabReserveDemo || null;
  const $ = id => document.getElementById(id);
  const esc = s => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = n => String(n).padStart(2, '0');
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const mobile = () => window.matchMedia('(max-width: 760px)').matches;

  const defaultFilter = () => ({ buildingId: '', roomId: '', equipmentId: '', mine: false, status: 'active', keyword: '', from: '', to: '' });
  const S = {
    session: null, me: null, config: { timeZone: 'Asia/Tokyo', calendarEnabled: false, maxBookingDays: 31 },
    m: { buildings: [], rooms: [], equipment: [], users: [] },
    tab: 'bookings', view: 'month', anchor: null, filter: defaultFilter(), filtersOpen: false,
    page: 0, listScope: 'upcoming', showExternal: true, maintPast: false, eqFilter: { buildingId: '', roomId: '' },
    loadSeq: 0, cache: { bookings: new Map(), maint: [], ext: [] }, rerender: null, calFrom: null,
  };

  /* ================= 日時（設定のタイムゾーンで表示・入力） ================= */
  const TZ = () => S.config.timeZone || 'Asia/Tokyo';
  const dtfCache = {};
  function dtf(tz) {
    if (!dtfCache[tz]) {
      dtfCache[tz] = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    }
    return dtfCache[tz];
  }
  function parts(t) {
    const o = {};
    dtf(TZ()).formatToParts(new Date(t)).forEach(p => { o[p.type] = p.value; });
    return { y: +o.year, m: +o.month, d: +o.day, h: +o.hour % 24, mi: +o.minute, s: +o.second };
  }
  function offsetMs(t) { const p = parts(t); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(t / 1000) * 1000; }
  /** タイムゾーン上の日付・時刻 → UTC ミリ秒 */
  function zoned(key, hm) {
    const [y, m, d] = key.split('-').map(Number);
    const [h, mi] = (hm || '00:00').split(':').map(Number);
    const guess = Date.UTC(y, m - 1, d, h, mi);
    let t = guess - offsetMs(guess);
    const o2 = offsetMs(t);
    if (guess - o2 !== t) t = guess - o2;
    return t;
  }
  const iso = t => new Date(t).toISOString();
  const keyOf = t => { const p = parts(t); return `${p.y}-${pad(p.m)}-${pad(p.d)}`; };
  const hmOf = t => { const p = parts(t); return `${pad(p.h)}:${pad(p.mi)}`; };
  const addDays = (key, n) => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
  const wdOf = key => { const [y, m, d] = key.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); };
  const WD = ['日', '月', '火', '水', '木', '金', '土'];
  const today = () => keyOf(Date.now());
  const fmtDay = (key, withYear) => { const [y, m, d] = key.split('-').map(Number); return `${withYear ? y + '/' : ''}${m}/${d}(${WD[wdOf(key)]})`; };
  const fmtDT = isoStr => { const t = Date.parse(isoStr), k = keyOf(t); return fmtDay(k, k.slice(0, 4) !== today().slice(0, 4)) + ' ' + hmOf(t); };
  function fmtRange(s, e) {
    const ts = Date.parse(s), te = Date.parse(e), ks = keyOf(ts), ke = keyOf(te);
    const yr = ks.slice(0, 4) !== today().slice(0, 4);
    if (ks === ke) return `${fmtDay(ks, yr)} ${hmOf(ts)}–${hmOf(te)}`;
    if (ke === addDays(ks, 1) && hmOf(te) === '00:00') return `${fmtDay(ks, yr)} ${hmOf(ts)}–24:00`;
    return `${fmtDT(s)} – ${fmtDT(e)}`;
  }
  const toInput = isoStr => { const t = Date.parse(isoStr); return keyOf(t) + 'T' + hmOf(t); };
  const fromInput = v => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v || '') ? iso(zoned(v.slice(0, 10), v.slice(11, 16))) : null);
  const tzLabel = () => (TZ() === 'Asia/Tokyo' ? '日本時間' : TZ());

  /* ================= サーバー通信 ================= */
  class ApiError extends Error {
    constructor(e) { super(e.message || 'エラーが発生しました。'); this.code = e.code; this.details = e.details || null; }
  }
  function newRequestId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  let pending = 0;
  function busy(delta) { pending += delta; document.documentElement.classList.toggle('loading', pending > 0); }
  const SIDE_EFFECTS = new Set(['syncBooking', 'checkSync']);
  async function api(action, payload, requestId, opts) {
    const body = JSON.stringify({ action, session: S.session, payload: payload || {}, requestId });
    const quiet = opts && opts.quiet;
    const t0 = performance.now();
    let json;
    if (!quiet) busy(1);
    try {
      if (DEMO) {
        await sleep(80);
        json = JSON.parse(DEMO.post(body));
      } else {
        const res = await fetch(CFG.apiUrl, {
          method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body,
          redirect: 'follow', credentials: 'omit', cache: 'no-store',
        });
        json = await res.json();
      }
    } catch (e) {
      throw new ApiError({ code: 'NETWORK', message: 'サーバーからの応答を確認できませんでした。通信状態を確認してください。' });
    } finally {
      if (!quiet) busy(-1);
    }
    if (json && typeof json.ms === 'number') {
      // 開発者ツールのコンソールで確認できる（サーバー処理時間と、通信を含む合計時間）
      console.info(`[Lab Reserve] ${action}${quiet ? '（先読み）' : ''}: サーバー処理 ${json.ms} ms / 合計 ${Math.round(performance.now() - t0)} ms`);
    }
    if (json && json.ok && (requestId || SIDE_EFFECTS.has(action))) invalidateViews();
    if (!json || !json.ok) {
      const err = new ApiError((json && json.error) || {});
      if (err.code === 'AUTH_REQUIRED' && action !== 'login') sessionExpired(err.message);
      throw err;
    }
    return json.data;
  }

  /* ================= ログイン ================= */
  /*
   * ブラウザへの保存（localStorage）：ログイン状態（最長6時間）と、すぐ表示するための前回の内容。
   * ログアウト・期限切れ・別の人のログインで消去する。共用PCでは使用後にログアウトすること。
   */
  const store = {
    get(k) { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 容量不足などは無視 */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* noop */ } },
  };
  function saveSession(d) {
    S.session = d.session;
    store.set('lr_session', { session: d.session, expiresAt: d.expiresAt });
  }
  function clearSession() {
    S.session = null;
    ['lr_session', 'lr_boot', 'lr_view'].forEach(k => store.del(k));
    try { sessionStorage.removeItem('lr_session'); } catch (e) { /* 旧版の保存場所 */ }
    rangeCache.clear(); listCache.clear();
  }
  function sessionExpired(msg) {
    clearSession();
    closeAllDialogs();
    showLogin(msg || 'もう一度ログインしてください。', true);
  }
  function showLogin(msg, allowAuto) {
    $('app').hidden = true;
    $('loginScreen').hidden = false;
    $('loginMessage').textContent = msg || '';
    if (DEMO) { renderDemoLogin(); return; }
    if (!CFG.apiUrl || !CFG.googleClientId || /XXXX/.test(CFG.apiUrl) || /^000000/.test(CFG.googleClientId)) {
      $('loginMessage').textContent = '設定ファイル（config.js）が未設定です。導入手順書の「画面の設定」を確認してください。';
      return;
    }
    initGsi(allowAuto !== false);
  }
  let gsiReady = false;
  async function initGsi(prompt) {
    for (let i = 0; i < 100 && !(window.google && google.accounts && google.accounts.id); i++) await sleep(100);
    if (!(window.google && google.accounts && google.accounts.id)) {
      $('loginMessage').textContent = 'Google のログイン部品を読み込めませんでした。通信状態や広告ブロッカーを確認し、再読み込みしてください。';
      return;
    }
    if (!gsiReady) {
      google.accounts.id.initialize({
        client_id: CFG.googleClientId, callback: onCredential, auto_select: true,
        cancel_on_tap_outside: true, context: 'signin', itp_support: true, use_fedcm_for_prompt: true,
      });
      gsiReady = true;
    }
    $('gsiButton').innerHTML = '';
    google.accounts.id.renderButton($('gsiButton'), { theme: 'outline', size: 'large', text: 'signin_with', shape: 'rectangular', locale: 'ja', width: 260 });
    if (prompt) google.accounts.id.prompt();
  }
  async function onCredential(resp) {
    $('loginMessage').textContent = 'ログインしています…';
    try {
      const d = await api('login', { idToken: resp.credential });
      saveSession(d);
      $('loginMessage').textContent = '';
      await start();
    } catch (e) {
      $('loginMessage').textContent = e.message;
    }
  }
  function renderDemoLogin() {
    $('gsiButton').innerHTML = '';
    $('demoLogin').innerHTML = '<p class="fine"><strong>デモモード</strong>：ブラウザ内の模擬サーバーで動いています（実データ・Google には接続しません）。ログインする利用者を選んでください。</p>' +
      '<div class="demo-users">' + DEMO.users().map(u => `<button type="button" data-act="demoLogin" data-id="${esc(u.id)}">${esc(u.label)}</button>`).join('') + '</div>';
  }
  async function logout() {
    try { await api('logout', {}); } catch (e) { /* セッション切れでもログアウト扱い */ }
    clearSession();
    if (!DEMO && window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect();
    showLogin('ログアウトしました。', false);
  }

  /* ================= 起動・メニュー ================= */
  function showApp() {
    $('loginScreen').hidden = true;
    $('app').hidden = false;
    $('whoName').textContent = S.me.name + (S.me.isAdmin ? '（システム管理者）' : '');
  }
  async function start() {
    if (!S.anchor) S.anchor = today();
    const cached = store.get('lr_boot');
    const shown = !!(cached && cached.session === S.session && cached.data);
    if (shown) {
      S.booting = true; // 起動時の最新化は bootstrap の1回にまとめる（表示側からは問い合わせない）
      applyBootstrap(cached.data);
      const v = store.get('lr_view');
      if (v && v.session === S.session) rangeCache.set(v.key, { data: v.data, at: 0 });
      showApp(); renderNav(); renderPage();
    }
    const q = S.tab === 'bookings' && CAL_VIEWS[S.view] ? rangeQuery(S.view, S.anchor) : null;
    let d;
    try {
      d = await api('bootstrap', q ? { query: q } : {});
    } catch (e) {
      S.booting = false;
      if (shown && e.code !== 'AUTH_REQUIRED') { setStatus('最新の情報を取得できませんでした（前回の内容を表示しています）：' + e.message, 'warn'); return; }
      throw e;
    }
    S.booting = false;
    const view = d.view;
    delete d.view;
    applyBootstrap(d);
    store.set('lr_boot', { session: S.session, data: d });
    if (q && view) { rememberRange(qkey(q), view); store.set('lr_view', { session: S.session, key: qkey(q), data: view }); }
    showApp(); renderNav();
    if (!shown || S.tab !== 'bookings') renderPage(); else loadView();
  }
  function applyBootstrap(d) {
    S.me = d.me; S.config = d.config;
    S.m = { buildings: d.buildings, rooms: d.rooms, equipment: d.equipment, users: d.users };
  }
  async function refreshMasters() {
    const d = await api('bootstrap', {});
    applyBootstrap(d);
    store.set('lr_boot', { session: S.session, data: d });
    renderNav();
  }

  function navItems() {
    const items = [['bookings', '予約'], ['equipment', '装置・連絡事項'], ['maintenance', 'メンテナンス']];
    if (S.config.calendarEnabled) items.push(['calendar', 'Google カレンダー']);
    if (S.me && S.me.isAdmin) items.push(['users', '利用者'], ['places', '建物・部屋']);
    return items;
  }
  function renderNav() {
    const html = navItems().map(([k, l]) => `<button type="button" data-act="tab" data-tab="${k}"${k === S.tab ? ' aria-current="page"' : ''}>${esc(l)}</button>`).join('');
    const ver = `<p class="muted" style="margin:16px 12px 0;font-size:.8rem">Lab Reserve v${esc(S.config.version || '')}<br>時刻：${esc(tzLabel())}</p>`;
    $('sideNav').innerHTML = html + ver;
    $('drawerNav').innerHTML = html + ver;
  }
  function setStatus(msg, kind) {
    const el = $('status');
    el.textContent = msg || '';
    el.className = 'status' + (kind ? ' ' + kind : '');
  }
  function renderPage() {
    S.rerender = null;
    const map = { bookings: renderBookingsPage, equipment: renderEquipmentPage, maintenance: renderMaintenancePage, calendar: renderCalendarPage, users: renderUsersPage, places: renderPlacesPage };
    if (!navItems().some(([k]) => k === S.tab)) S.tab = 'bookings';
    (map[S.tab] || renderBookingsPage)();
  }

  /* ================= ダイアログ ================= */
  let modalOpener = null;
  function openModal(title, html, onReady) {
    const m = $('modal');
    if (!m.open) modalOpener = document.activeElement;
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = html;
    if (!m.open) m.showModal();
    const first = $('modalBody').querySelector('input:not([type=hidden]),select,textarea,button');
    if (first) first.focus(); else m.querySelector('.close-x').focus();
    if (onReady) onReady($('modalBody'));
  }
  function closeModal() { if ($('modal').open) $('modal').close(); }
  function closeAllDialogs() { document.querySelectorAll('dialog[open]').forEach(d => d.close()); }
  $('modal').addEventListener('close', () => { if (modalOpener && document.contains(modalOpener)) modalOpener.focus(); modalOpener = null; });

  function confirmDialog(title, message, okLabel, danger) {
    return new Promise(resolve => {
      openModal(title, `<p class="pre">${esc(message)}</p><div class="actions"><button type="button" class="${danger ? 'danger' : 'primary'}" id="cfOk">${esc(okLabel)}</button><button type="button" id="cfNo">やめる</button></div>`);
      let done = false;
      const finish = v => { if (done) return; done = true; resolve(v); };
      $('cfOk').onclick = () => finish(true);
      $('cfNo').onclick = () => { closeModal(); finish(false); };
      $('modal').addEventListener('close', () => finish(false), { once: true });
    });
  }

  /** 書き込み操作。requestId はフォームを開いたときに作り、成功するまで同じものを再送に使う。 */
  async function submitWrite(form, action, payload, onDone) {
    const msg = form.querySelector('.form-msg');
    const btns = form.querySelectorAll('button');
    if (form.dataset.busy) return;
    form.dataset.busy = '1';
    btns.forEach(b => { b.disabled = true; });
    msg.className = 'form-msg';
    msg.textContent = '';
    try {
      const d = await api(action, payload, form.dataset.rid);
      form.dataset.rid = newRequestId();
      closeModal();
      await onDone(d);
      if (d && d.replayed) setStatus('この操作は前回の送信で既に保存されていました（二重登録はしていません）。', 'warn');
    } catch (e) {
      msg.innerHTML = errorHtml(e);
      if (e.code === 'NETWORK') {
        msg.innerHTML += '<br>もう一度「保存」を押すと同じ操作として安全に再送します（二重に登録されることはありません）。';
      }
    } finally {
      delete form.dataset.busy;
      btns.forEach(b => { b.disabled = false; });
    }
  }
  function errorHtml(e) {
    let h = esc(e.message);
    const d = e.details || {};
    if (d.bookings && d.bookings.length) {
      h += '<ul class="conflicts">' + d.bookings.map(b => `<li>${esc(b.equipmentName)}：${esc(fmtRange(b.start, b.end))}（${esc(b.ownerName)}）</li>`).join('') + '</ul>';
    }
    if (d.maintenance && d.maintenance.length) {
      h += '<ul class="conflicts">' + d.maintenance.map(m => `<li>メンテナンス：${esc(fmtRange(m.start, m.end))} ${esc(m.content)}</li>`).join('') + '</ul>';
    }
    for (const [k, label] of [['rooms', '部屋'], ['equipment', '装置']]) {
      if (d[k] && d[k].length) h += `<br>${label}：${d[k].map(esc).join('、')}`;
    }
    if (e.code === 'STALE') h += '<br>画面を閉じて最新の内容を確認してから、もう一度操作してください。';
    return h;
  }
  async function simpleAction(fn, okMsg) {
    try {
      await fn();
      if (okMsg) setStatus(okMsg);
    } catch (e) {
      setStatus(e.message + (e.details && e.details.equipment ? '（' + e.details.equipment.join('、') + '）' : ''), 'error');
      window.scrollTo({ top: 0 });
    }
  }

  /* ================= 名前の参照 ================= */
  const building = id => S.m.buildings.find(b => b.id === id);
  const room = id => S.m.rooms.find(r => r.id === id);
  const equipment = id => S.m.equipment.find(e => e.id === id);
  const placeName = eq => (eq ? [building(eq.buildingId), room(eq.roomId)].filter(Boolean).map(x => x.name).join(' / ') : '');
  function eqColor(id) { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return `hsl(${h % 360} 45% 38%)`; }
  function equipmentOptions(selected, list, emptyLabel) {
    const groups = new Map();
    for (const e of list) {
      const g = placeName(e) || '場所未設定';
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(e);
    }
    let h = emptyLabel !== undefined ? `<option value="">${esc(emptyLabel)}</option>` : '';
    for (const [g, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0], 'ja'))) {
      h += `<optgroup label="${esc(g)}">` + items.sort((a, b) => a.name.localeCompare(b.name, 'ja'))
        .map(e => `<option value="${esc(e.id)}"${e.id === selected ? ' selected' : ''}>${esc(e.name)}</option>`).join('') + '</optgroup>';
    }
    return h;
  }
  const options = (items, selected, empty) => (empty !== undefined ? `<option value="">${esc(empty)}</option>` : '') +
    items.map(x => `<option value="${esc(x.id)}"${x.id === selected ? ' selected' : ''}>${esc(x.name)}</option>`).join('');

  /* ================= 予約ページ ================= */
  const VIEWS = [['month', '月', '月カレンダー'], ['week', '週', '週カレンダー'], ['day', '日', '日・装置別カレンダー'], ['list', '一覧', '予約一覧'], ['equip', '装置別', '装置ごとの予約一覧']];

  function renderBookingsPage() {
    $('page').innerHTML = `
      <div class="page-head"><h1>予約</h1><button type="button" class="primary" data-act="newBooking">＋ 新規予約</button></div>
      <div class="viewbar" role="group" aria-label="表示の切り替え">
        ${VIEWS.map(([k, l, al]) => `<button type="button" data-act="view" data-v="${k}" aria-pressed="${S.view === k}" aria-label="${al}" title="${al}">${l}</button>`).join('')}
      </div>
      <details class="filters" id="filters"${S.filtersOpen ? ' open' : ''}>
        <summary><span>絞り込み・検索</span><span id="filterBadge"></span><span id="filterSummary" class="filter-summary"></span></summary>
        <div class="filter-grid" id="filterGrid"></div>
      </details>
      <div id="viewArea" aria-live="polite"></div>`;
    $('filters').addEventListener('toggle', () => { S.filtersOpen = $('filters').open; });
    renderFilterGrid();
    loadView();
  }

  function filteredEquipment(f) {
    return S.m.equipment.filter(e => (!f.buildingId || e.buildingId === f.buildingId) && (!f.roomId || e.roomId === f.roomId));
  }
  function renderFilterGrid() {
    const f = S.filter;
    const rooms = S.m.rooms.filter(r => !f.buildingId || r.buildingId === f.buildingId)
      .map(r => ({ id: r.id, name: (f.buildingId ? '' : (building(r.buildingId) || {}).name + ' / ') + r.name }));
    $('filterGrid').innerHTML = `
      <label>建物<select id="fBuilding">${options(S.m.buildings, f.buildingId, 'すべての建物')}</select></label>
      <label>部屋<select id="fRoom">${options(rooms, f.roomId, 'すべての部屋')}</select></label>
      <label>装置<select id="fEquipment">${equipmentOptions(f.equipmentId, filteredEquipment(f), 'すべての装置')}</select></label>
      <label>期間の開始<input type="date" id="fFrom" value="${esc(f.from)}"></label>
      <label>期間の終了<input type="date" id="fTo" value="${esc(f.to)}"></label>
      <label>状態<select id="fStatus">
        <option value="active"${f.status === 'active' ? ' selected' : ''}>有効な予約</option>
        <option value="cancelled"${f.status === 'cancelled' ? ' selected' : ''}>取消済み</option>
        <option value="all"${f.status === 'all' ? ' selected' : ''}>すべて</option></select></label>
      <label>キーワード<input type="search" id="fKeyword" value="${esc(f.keyword)}" placeholder="装置名・メーカー・型番・利用者・備考" enterkeyhint="search"></label>
      <label class="check"><input type="checkbox" id="fMine"${f.mine ? ' checked' : ''}>自分の予約だけ</label>
      <div><button type="button" data-act="resetFilter">条件をすべて解除</button></div>`;
    const on = (id, ev, fn) => $(id).addEventListener(ev, fn);
    on('fBuilding', 'change', e => { f.buildingId = e.target.value; f.roomId = ''; f.equipmentId = ''; filterChanged(true); });
    on('fRoom', 'change', e => { f.roomId = e.target.value; f.equipmentId = ''; filterChanged(true); });
    on('fEquipment', 'change', e => { f.equipmentId = e.target.value; filterChanged(); });
    on('fFrom', 'change', e => { f.from = e.target.value; filterChanged(); });
    on('fTo', 'change', e => { f.to = e.target.value; filterChanged(); });
    on('fStatus', 'change', e => { f.status = e.target.value; filterChanged(); });
    on('fMine', 'change', e => { f.mine = e.target.checked; filterChanged(); });
    let timer = null;
    on('fKeyword', 'input', e => { clearTimeout(timer); timer = setTimeout(() => { f.keyword = e.target.value.trim(); filterChanged(); }, 400); });
    updateFilterSummary();
  }
  function filterChanged(rebuild) {
    S.page = 0;
    if (rebuild) {
      const active = document.activeElement && document.activeElement.id;
      renderFilterGrid();
      if (active && $(active)) $(active).focus();
    }
    updateFilterSummary();
    loadView();
  }
  function activeConditions() {
    const f = S.filter, out = [];
    if (f.buildingId) out.push((building(f.buildingId) || {}).name || '建物');
    if (f.roomId) out.push((room(f.roomId) || {}).name || '部屋');
    if (f.equipmentId) out.push((equipment(f.equipmentId) || {}).name || '装置');
    if (f.from || f.to) out.push(`${f.from ? fmtDay(f.from) : ''}〜${f.to ? fmtDay(f.to) : ''}`);
    if (f.status !== 'active') out.push(f.status === 'cancelled' ? '取消済み' : '取消を含む');
    if (f.mine) out.push('自分の予約');
    if (f.keyword) out.push(`「${f.keyword}」`);
    return out;
  }
  function updateFilterSummary() {
    const c = activeConditions();
    $('filterBadge').innerHTML = c.length ? `<span class="filter-badge">${c.length}件の条件</span>` : '';
    $('filterSummary').textContent = c.length ? '絞り込み中：' + c.join('・') : '条件なし';
  }
  function filterPayload() {
    const f = S.filter;
    return {
      buildingId: f.buildingId, roomId: f.roomId, equipmentId: f.equipmentId, mine: f.mine, status: f.status, keyword: f.keyword,
      fromUtc: f.from ? iso(zoned(f.from)) : '', toUtc: f.to ? iso(zoned(addDays(f.to, 1))) : '',
    };
  }

  async function loadView() {
    const seq = ++S.loadSeq;
    const area = $('viewArea');
    if (!area) return;
    if (S.filter.from && S.filter.to && S.filter.from > S.filter.to) {
      area.innerHTML = '<p class="empty">期間の終了日は開始日以降にしてください。</p>';
      return;
    }
    area.setAttribute('aria-busy', 'true');
    try {
      const fn = CAL_VIEWS[S.view] ? loadCalendar : loadList;
      await fn(seq);
    } catch (e) {
      if (seq !== S.loadSeq) return;
      area.classList.remove('stale');
      area.innerHTML = `<div class="card"><p>${esc(e.message)}</p><button type="button" data-act="reload">再読み込み</button></div>`;
    } finally {
      if (seq === S.loadSeq) area.removeAttribute('aria-busy');
    }
  }

  /* ---------- 表示データのキャッシュ ---------- */
  const CAL_VIEWS = { month: true, week: true, day: true };
  const FRESH_MS = 20000;            // この時間内に取得した内容は問い合わせずに使う
  const PREFETCH_KEEP_MS = 5 * 60000; // 先読みした内容を使う期間（表示後に裏で最新化）
  const rangeCache = new Map();
  const listCache = new Map();
  const qkey = q => JSON.stringify(q);
  function monthGrid(anchor) {
    const ym = anchor.slice(0, 7), first = ym + '-01';
    const [y, m] = ym.split('-').map(Number);
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const gridStart = addDays(first, -wdOf(first));
    const weeks = Math.ceil((wdOf(first) + dim) / 7);
    return { ym, gridStart, weeks, gridEnd: addDays(gridStart, weeks * 7) };
  }
  function rangeKeys(view, anchor) {
    if (view === 'month') { const g = monthGrid(anchor); return [g.gridStart, g.gridEnd]; }
    if (view === 'week') { const ws = addDays(anchor, -wdOf(anchor)); return [ws, addDays(ws, 7)]; }
    return [anchor, addDays(anchor, 1)];
  }
  function rangeQuery(view, anchor) {
    const [a, b] = rangeKeys(view, anchor);
    return { filter: filterPayload(), range: { start: iso(zoned(a)), end: iso(zoned(b)) }, includeExternal: S.showExternal };
  }
  function neighbors(view, anchor) {
    if (view === 'month') { const [y, m] = anchor.split('-').map(Number); return [1, -1].map(d => new Date(Date.UTC(y, m - 1 + d, 1)).toISOString().slice(0, 10)); }
    const step = view === 'week' ? 7 : 1;
    return [step, -step].map(d => addDays(anchor, d));
  }
  function rememberRange(key, data) {
    rangeCache.delete(key);
    rangeCache.set(key, { data, at: Date.now() });
    while (rangeCache.size > 40) rangeCache.delete(rangeCache.keys().next().value);
  }
  /** 同じ条件で、より広い期間を読み込み済みなら、その中から切り出す（週・日表示は月の内容から作れる） */
  function deriveRange(q) {
    const s0 = Date.parse(q.range.start), e0 = Date.parse(q.range.end);
    const fk = JSON.stringify(q.filter);
    for (const [k, c] of rangeCache) {
      let p;
      try { p = JSON.parse(k); } catch (e) { continue; }
      if (JSON.stringify(p.filter) !== fk || p.includeExternal !== q.includeExternal) continue;
      if (Date.parse(p.range.start) > s0 || Date.parse(p.range.end) < e0 || c.data.truncated) continue;
      const ov = x => Date.parse(x.start) < e0 && Date.parse(x.end) > s0;
      const d = c.data;
      return {
        at: c.at,
        data: {
          items: d.items.filter(ov), truncated: false, total: d.items.filter(ov).length,
          maintenance: (d.maintenance || []).filter(ov),
          external: d.external ? Object.assign({}, d.external, { items: (d.external.items || []).filter(ov) }) : undefined,
        },
      };
    }
    return null;
  }
  function invalidateViews() { rangeCache.clear(); listCache.clear(); store.del('lr_view'); }
  function applyRange(d) {
    S.cache.bookings = new Map(d.items.map(b => [b.id, b]));
    S.cache.maint = d.maintenance || [];
    S.cache.ext = (d.external && d.external.items) || [];
    S.cache.extInfo = d.external || null;
    S.cache.truncated = !!d.truncated;
  }
  let prefetchTimer = null;
  function schedulePrefetch(view, anchor) {
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(async () => {
      for (const a of neighbors(view, anchor)) {
        if (S.view !== view || S.tab !== 'bookings' || document.hidden) return;
        const q = rangeQuery(view, a), k = qkey(q), c = rangeCache.get(k);
        if (c && Date.now() - c.at < PREFETCH_KEEP_MS) continue;
        try { rememberRange(k, await api('queryBookings', q, undefined, { quiet: true })); } catch (e) { return; }
      }
      await prefetchLists();
    }, 800);
  }
  async function loadCalendar(seq) {
    const view = S.view, anchor = S.anchor, q = rangeQuery(view, anchor), key = qkey(q);
    const c = rangeCache.get(key) || deriveRange(q);
    if (c) { applyRange(c.data); drawCalendar(key); } else if (S.drawnKey !== key) $('viewArea').classList.add('stale');
    if (c && S.booting) return;
    if (c && Date.now() - c.at < FRESH_MS) { schedulePrefetch(view, anchor); return; }
    let d;
    try {
      d = await api('queryBookings', q);
    } catch (e) {
      if (c && seq === S.loadSeq) { setStatus('最新の情報を取得できませんでした（前回の内容を表示しています）：' + e.message, 'warn'); return; }
      throw e;
    }
    rememberRange(key, d);
    if (seq !== S.loadSeq) return;
    if (!c || JSON.stringify(c.data) !== JSON.stringify(d)) { applyRange(d); drawCalendar(key); }
    store.set('lr_view', { session: S.session, key, data: d });
    schedulePrefetch(view, anchor);
  }
  function drawCalendar(key) {
    $('viewArea').classList.remove('stale');
    const draw = { month: drawMonth, week: drawWeek, day: drawDay }[S.view];
    S.rerender = () => draw(key);
    S.rerender();
  }
  /** 同じ表示の描き直しでは、スクロール位置を保つ */
  function keepScroll(key, render) {
    const prev = $('tlScroll');
    const keep = prev && S.drawnKey === key ? { t: prev.scrollTop, l: prev.scrollLeft } : null;
    render();
    S.drawnKey = key;
    const w = $('tlScroll');
    if (!w) return;
    if (keep) { w.scrollTop = keep.t; w.scrollLeft = keep.l; } else scrollToMorning(w);
  }
  function entriesForDay(key) {
    const s = zoned(key), e = zoned(addDays(key, 1));
    const ov = x => Date.parse(x.start) < e && Date.parse(x.end) > s;
    const out = [];
    for (const b of S.cache.bookings.values()) if (ov(b)) out.push({ kind: 'b', x: b });
    S.cache.maint.forEach((m, i) => { if (ov(m)) out.push({ kind: 'm', x: m, i }); });
    S.cache.ext.forEach((x, i) => { if (ov(x)) out.push({ kind: 'x', x, i }); });
    return out.sort((a, b) => (a.x.start < b.x.start ? -1 : a.x.start > b.x.start ? 1 : 0));
  }
  function legend(xInfo) {
    const ext = S.config.calendarEnabled
      ? `<span><i class="lg-ext"></i>Google の予定（参照のみ・<strong>重複判定に含まれません</strong>）</span>
         <label class="check"><input type="checkbox" data-act="toggleExt"${S.showExternal ? ' checked' : ''}>Google の予定も表示</label>`
      : '';
    const extNote = xInfo && (xInfo.error || xInfo.truncated)
      ? `<p class="status warn">${xInfo.error ? 'Google カレンダーの予定を取得できませんでした：' + esc(xInfo.error) : 'Google の予定が多いため一部のみ表示しています。'}</p>` : '';
    return `<div class="legend"><span><i class="lg-booking"></i>予約</span><span><i class="lg-maint"></i>メンテナンス（予約不可）</span>${ext}</div>${extNote}`;
  }
  function calHead(title, buttons, inputHtml) {
    return `<div class="cal-head"><h2>${esc(title)}</h2><div class="cal-nav">${buttons.map(([l, a, v]) => `<button type="button" data-act="${a}" data-v="${v}">${l}</button>`).join('')}${inputHtml}</div></div>`;
  }
  function entryLabel(en) {
    if (en.kind === 'b') return [en.x.equipmentName, en.x.ownerName + (en.x.cancelled ? '（取消）' : '')];
    if (en.kind === 'm') return ['メンテ', en.x.equipmentName];
    return ['Google', en.x.title];
  }
  function entryAttrs(en) {
    const label = entryLabel(en).join(' ') + ' ' + fmtRange(en.x.start, en.x.end);
    if (en.kind === 'b') return `data-act="openBooking" data-id="${esc(en.x.id)}" aria-label="${esc(label)}" title="${esc(label)}"`;
    if (en.kind === 'm') return `data-act="openMaint" data-i="${en.i}" aria-label="${esc('メンテナンス ' + label)}" title="${esc(label)}"`;
    return `data-act="openExt" data-i="${en.i}" aria-label="${esc('Googleカレンダーの予定 ' + label)}" title="${esc(label)}"`;
  }
  const entryClass = en => (en.kind === 'm' ? ' maint' : en.kind === 'x' ? ' ext' : '') + (en.kind === 'b' && en.x.cancelled ? ' cancelled' : '') + (en.kind === 'b' && en.x.mine ? ' mine' : '');

  /* ---------- 月 ---------- */
  function drawMonth(key) {
    const { ym, gridStart, weeks } = monthGrid(S.anchor);
    const [y, m] = ym.split('-').map(Number);
    const max = mobile() ? 2 : 3, t = today();
    let cells = WD.map((w, i) => `<div class="wd${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}" aria-hidden="true">${w}</div>`).join('');
    for (let i = 0; i < weeks * 7; i++) {
      const k = addDays(gridStart, i);
      const ens = entriesForDay(k);
      const out = k.slice(0, 7) !== ym;
      const d = +k.slice(8);
      let h = `<div class="cell${out ? ' out' : ''}${k === t ? ' today' : ''}">`;
      h += `<button type="button" class="daynum" data-act="openDay" data-k="${k}" aria-label="${esc(fmtDay(k, true))}の予定（${ens.length}件）">${d}</button>`;
      for (const en of ens.slice(0, max)) {
        const [a, b] = entryLabel(en);
        h += `<button type="button" class="ev${entryClass(en)}" style="--c:${en.kind === 'b' ? eqColor(en.x.equipmentId) : ''}" ${entryAttrs(en)}><span>${esc(a)}</span><span>${esc(b)}</span></button>`;
      }
      if (ens.length > max) h += `<button type="button" class="more" data-act="openDay" data-k="${k}">ほか${ens.length - max}件</button>`;
      cells += h + '</div>';
    }
    $('viewArea').innerHTML = calHead(`${y}年${m}月`, [['前月', 'shift', -1], ['今月', 'shift', 0], ['翌月', 'shift', 1]],
      `<input type="month" id="monthPick" value="${ym}" aria-label="表示する月">`) + legend(S.cache.extInfo) +
      (S.cache.truncated ? '<p class="status warn">件数が多いため一部のみ表示しています。条件で絞り込んでください。</p>' : '') +
      `<div class="month" role="grid" aria-label="${y}年${m}月の予約">${cells}</div>` +
      '<p class="muted">日付や予定を押すと、省略されていない詳細を表示します。</p>';
    $('monthPick').addEventListener('change', e => { if (/^\d{4}-\d{2}$/.test(e.target.value)) { S.anchor = e.target.value + '-01'; loadView(); } });
    S.drawnKey = key;
  }

  function openDay(key) {
    const ens = entriesForDay(key);
    const body = ens.length ? ens.map(en => {
      if (en.kind === 'b') return bookingCard(en.x, true);
      if (en.kind === 'm') return `<div class="card"><h3>メンテナンス：${esc(en.x.equipmentName)}</h3><p>${esc(fmtRange(en.x.start, en.x.end))}</p><p class="pre">${esc(en.x.content)}</p><p class="muted">この期間は予約できません。</p></div>`;
      return `<div class="card"><h3>${esc(en.x.title)}</h3><p>${esc(en.x.allDay ? fmtDay(keyOf(Date.parse(en.x.start))) + ' 終日' : fmtRange(en.x.start, en.x.end))}</p><p class="muted">Google カレンダーの予定（参照のみ・重複判定には含まれません）</p></div>`;
    }).join('') : '<p class="empty">この日の予定はありません。</p>';
    openModal(`${fmtDay(key, true)} の予定`, `<div class="actions" style="margin-top:0"><button type="button" class="primary" data-act="newBookingOn" data-k="${key}">この日に予約</button><button type="button" data-act="gotoDay" data-k="${key}">日・装置別で見る</button></div><div class="list" style="margin-top:12px">${body}</div>`);
  }

  /* ---------- 週・日（時間軸） ---------- */
  const timed = ens => ens.filter(en => !(en.kind === 'x' && en.x.allDay));
  const allDayTitles = key => entriesForDay(key).filter(en => en.kind === 'x' && en.x.allDay).map(en => en.x.title);
  function layout(ens, key) {
    const ds = zoned(key), de = zoned(addDays(key, 1)), len = de - ds;
    const segs = timed(ens).map(en => ({ en, s: Math.max(ds, Date.parse(en.x.start)), t: Math.min(de, Date.parse(en.x.end)) }))
      .filter(g => g.t > g.s).sort((a, b) => a.s - b.s || b.t - a.t);
    const out = [];
    let cluster = [], end = -Infinity;
    const flush = () => {
      const lanes = [];
      for (const g of cluster) {
        let i = lanes.findIndex(v => v <= g.s);
        if (i < 0) { i = lanes.length; lanes.push(0); }
        lanes[i] = g.t; g.lane = i;
      }
      cluster.forEach(g => { g.lanes = lanes.length; });
      out.push(...cluster);
      cluster = [];
    };
    for (const g of segs) {
      if (cluster.length && g.s >= end) { flush(); end = -Infinity; }
      cluster.push(g); end = Math.max(end, g.t);
    }
    if (cluster.length) flush();
    return out.map(g => Object.assign(g, {
      top: (g.s - ds) / len * 100, height: (g.t - g.s) / len * 100,
      contBefore: Date.parse(g.en.x.start) < ds, contAfter: Date.parse(g.en.x.end) > de,
    }));
  }
  function tlEvent(g, mode) {
    const en = g.en;
    let lines;
    if (en.kind === 'b') {
      const st = g.contBefore ? '00:00' : hmOf(g.s), et = g.contAfter ? '24:00' : hmOf(g.t);
      lines = mode === 'day' ? [en.x.ownerName + (en.x.cancelled ? '（取消）' : ''), `${st}–${et}`] : [en.x.equipmentName, en.x.ownerName];
    } else lines = entryLabel(en);
    const w = 100 / g.lanes;
    return `<button type="button" class="tl-ev${entryClass(en)}" style="top:${g.top}%;height:max(16px,${g.height}%);left:calc(${g.lane * w}% + 1px);width:calc(${w}% - 2px);${en.kind === 'b' ? 'border-left:3px solid ' + eqColor(en.x.equipmentId) : ''}" ${entryAttrs(en)}>` +
      `${g.contBefore ? '<span>↑続き</span>' : ''}${lines.map(l => `<span>${esc(l)}</span>`).join('')}${g.contAfter ? '<span>↓続く</span>' : ''}</button>`;
  }
  function hoursCol() { let h = '<div class="tl-hours" aria-hidden="true">'; for (let i = 0; i < 24; i++) h += `<div>${pad(i)}:00</div>`; return h + '</div>'; }
  function nowLine(key) {
    if (key !== today()) return '';
    const ds = zoned(key), de = zoned(addDays(key, 1));
    return `<div class="now-line" style="top:${(Date.now() - ds) / (de - ds) * 100}%"></div>`;
  }
  function scrollToMorning(wrap) {
    const col = wrap.querySelector('.tl-col');
    if (col) wrap.scrollTop = col.offsetHeight / 24 * 8;
  }

  function drawWeek(key) {
    const ws = addDays(S.anchor, -wdOf(S.anchor));
    const days = Array.from({ length: 7 }, (_, i) => addDays(ws, i));
    const t = today();
    let grid = `<div class="tl" style="grid-template-columns:${mobile() ? 30 : 46}px repeat(7, minmax(0, 1fr))">`;
    grid += '<div class="tl-corner">時刻</div>';
    grid += days.map((k, i) => {
      const ad = S.config.calendarEnabled && S.showExternal ? allDayTitles(k) : [];
      return `<button type="button" class="tl-head${k === t ? ' today' : ''}" data-act="gotoDay" data-k="${k}" aria-label="${esc(fmtDay(k, true))}を日・装置別で表示${ad.length ? '（終日の Google 予定：' + esc(ad.join('、')) + '）' : ''}">${+k.slice(5, 7)}/${+k.slice(8)}<small>${WD[i]}</small>${ad.length ? `<small class="allday">終日:${esc(ad.join('、'))}</small>` : ''}</button>`;
    }).join('');
    grid += hoursCol();
    grid += days.map(k => `<div class="tl-col">${nowLine(k)}${layout(entriesForDay(k), k).map(g => tlEvent(g, 'week')).join('')}</div>`).join('');
    grid += '</div>';
    keepScroll(key, () => {
    $('viewArea').innerHTML = calHead(`${fmtDay(ws, true)} – ${fmtDay(addDays(ws, 6))}`, [['前週', 'shift', -7], ['今週', 'shift', 0], ['翌週', 'shift', 7]],
      `<input type="date" id="datePick" value="${S.anchor}" aria-label="表示する日">`) + legend(S.cache.extInfo) +
      (S.cache.truncated ? '<p class="status warn">件数が多いため一部のみ表示しています。</p>' : '') +
      `<div class="tl-scroll" id="tlScroll">${grid}</div><p class="muted">${tzLabel()}・0〜24時。重なる予約は横に並べて表示します。日付を押すと日・装置別表示に切り替わります。${!S.filter.equipmentId ? '装置で絞り込むと見やすくなります。' : ''}</p>`;
    bindDatePick();
    });
  }

  function drawDay(key) {
    const k = S.anchor;
    const f = S.filter;
    const cols = filteredEquipment(f).filter(e => !f.equipmentId || e.id === f.equipmentId)
      .sort((a, b) => placeName(a).localeCompare(placeName(b), 'ja') || a.name.localeCompare(b.name, 'ja'))
      .map(e => ({ id: e.id, name: e.name, sub: placeName(e), active: true }));
    for (const b of S.cache.bookings.values()) {
      if (!cols.some(c => c.id === b.equipmentId)) cols.push({ id: b.equipmentId, name: b.equipmentName, sub: '削除済み（履歴）', active: false });
    }
    const ens = entriesForDay(k);
    const showExt = S.config.calendarEnabled && S.showExternal;
    const colW = mobile() ? 128 : 160;
    const n = cols.length + (showExt ? 1 : 0);
    const t = today();
    let grid = `<div class="tl" style="grid-template-columns:${mobile() ? 38 : 50}px repeat(${n}, minmax(${colW}px, 1fr));width:max-content;min-width:100%">`;
    grid += '<div class="tl-corner">時刻</div>';
    if (showExt) { const ad = allDayTitles(k); grid += `<div class="tl-head">Google の予定<small>参照のみ</small>${ad.length ? `<small class="allday">終日:${esc(ad.join('、'))}</small>` : ''}</div>`; }
    grid += cols.map(c => c.active
      ? `<button type="button" class="tl-head" data-act="newBookingFor" data-eq="${esc(c.id)}" data-k="${k}" aria-label="${esc(c.name)}を${esc(fmtDay(k, true))}に予約">${esc(c.name)}<small>＋ この装置を予約</small></button>`
      : `<div class="tl-head">${esc(c.name)}<small>${esc(c.sub)}</small></div>`).join('');
    grid += hoursCol();
    if (showExt) grid += `<div class="tl-col">${layout(ens.filter(en => en.kind === 'x'), k).map(g => tlEvent(g, 'day')).join('')}</div>`;
    grid += cols.map(c => `<div class="tl-col">${nowLine(k)}${layout(ens.filter(en => en.kind !== 'x' && en.x.equipmentId === c.id), k).map(g => tlEvent(g, 'day')).join('')}</div>`).join('');
    grid += '</div>';
    const cnt = ens.filter(en => en.kind === 'b').length;
    keepScroll(key, () => {
    $('viewArea').innerHTML = calHead(`${fmtDay(k, true)}${k === t ? '（今日）' : ''} · 装置別`, [['前日', 'shift', -1], ['今日', 'shift', 0], ['翌日', 'shift', 1]],
      `<input type="date" id="datePick" value="${k}" aria-label="表示する日">`) + legend(S.cache.extInfo) +
      (cols.length ? `<div class="tl-scroll" id="tlScroll">${grid}</div>` : '<p class="empty">表示できる装置がありません。建物・部屋・装置の絞り込みを確認してください。</p>') +
      `<p class="muted">予約 ${cnt} 件 · ${tzLabel()}・0〜24時。装置名を押すとその装置・日付で新規予約できます。装置が多いときは左右にスクロールできます（時刻の列は固定）。</p>`;
    bindDatePick();
    });
  }
  function bindDatePick() {
    const el = $('datePick');
    if (el) el.addEventListener('change', e => { if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) { S.anchor = e.target.value; loadView(); } });
  }

  /* ---------- 一覧・装置ごと ---------- */
  async function loadList(seq) {
    S.rerender = null;
    const hasPeriod = !!(S.filter.from || S.filter.to);
    const q = listQuery(S.view, S.page);
    const key = qkey(q), c = listCache.get(key);
    if (c) drawList(c.data, hasPeriod); else $('viewArea').classList.add('stale');
    if (c && Date.now() - c.at < FRESH_MS) return;
    const d = await api('queryBookings', q);
    listCache.set(key, { data: d, at: Date.now() });
    if (seq !== S.loadSeq) return;
    if (!c || JSON.stringify(c.data) !== JSON.stringify(d)) drawList(d, hasPeriod);
  }
  function listQuery(view, page) {
    const hasPeriod = !!(S.filter.from || S.filter.to);
    return {
      filter: filterPayload(), page, pageSize: 20, order: view === 'equip' ? 'equipment' : 'start',
      upcoming: !hasPeriod && S.listScope === 'upcoming', desc: !hasPeriod && S.listScope === 'all',
    };
  }
  async function prefetchLists() {
    for (const v of ['list', 'equip']) {
      if (S.tab !== 'bookings' || document.hidden) return;
      const q = listQuery(v, 0), k = qkey(q), c = listCache.get(k);
      if (c && Date.now() - c.at < PREFETCH_KEEP_MS) continue;
      try { listCache.set(k, { data: await api('queryBookings', q, undefined, { quiet: true }), at: Date.now() }); } catch (e) { return; }
    }
  }
  function drawList(d, hasPeriod) {
    $('viewArea').classList.remove('stale');
    S.drawnKey = null;
    S.cache.bookings = new Map(d.items.map(b => [b.id, b]));
    S.page = d.page;
    let body = '', prev = null;
    for (const b of d.items) {
      if (S.view === 'equip' && b.equipmentId !== prev) {
        body += `<h3 class="group-title">${esc(b.equipmentName)}${b.equipmentDeleted ? '（削除済み）' : ''}</h3>`;
        prev = b.equipmentId;
      }
      body += bookingCard(b, false);
    }
    const scope = `<label style="max-width:320px">表示範囲<select id="listScope"${hasPeriod ? ' disabled' : ''}>
        <option value="upcoming"${S.listScope === 'upcoming' ? ' selected' : ''}>今後の予約（開始が近い順）</option>
        <option value="all"${S.listScope === 'all' ? ' selected' : ''}>過去を含む（新しい順）</option></select></label>
        ${hasPeriod ? '<p class="muted">期間を指定しているため、その期間の予約を開始が早い順に表示しています。</p>' : ''}`;
    const pager = d.pages > 1 ? `<nav class="pager" aria-label="ページ移動">
        <button type="button" data-act="page" data-v="-1"${d.page === 0 ? ' disabled' : ''}>前の20件</button>
        <span>${d.page + 1} / ${d.pages} ページ</span>
        <button type="button" data-act="page" data-v="1"${d.page >= d.pages - 1 ? ' disabled' : ''}>次の20件</button></nav>` : '';
    $('viewArea').innerHTML = scope + `<p class="muted">${d.total}件${d.pages > 1 ? `（${d.page * d.pageSize + 1}〜${Math.min(d.total, (d.page + 1) * d.pageSize)}件目）` : ''}</p>` +
      (d.items.length ? `<div class="list">${body}</div>` : '<p class="empty">条件に合う予約はありません。</p>') + pager;
    const sc = $('listScope');
    if (sc) sc.addEventListener('change', e => { S.listScope = e.target.value; S.page = 0; loadView(); });
  }

  const CAL = {
    none: ['未反映', 'gray'], pending: ['反映中', 'warn'], synced: ['Google 反映済み', ''], outdated: ['変更後 未反映', 'warn'],
    failed: ['反映失敗', 'err'], unknown: ['反映結果 不明', 'err'],
  };
  function calTag(b) {
    if (!S.config.calendarEnabled) return '';
    if (b.calState === 'none') return ''; // 未反映は詳細画面で表示（一覧では反映の要否がある状態だけ強調）
    const [l, c] = CAL[b.calState] || CAL.none;
    return `<span class="tag ${c}">${esc(l)}</span>`;
  }
  function bookingCard(b, inDialog) {
    return `<article class="card bk${b.cancelled ? ' cancelled' : ''}">
      <div><div class="bk-title">${esc(b.equipmentName)}${b.equipmentDeleted ? '（削除済み装置）' : ''}</div>
        <div>${esc(fmtRange(b.start, b.end))}</div>
        <div>予約者：${esc(b.ownerName)}</div>
        ${b.note ? `<div class="pre muted">${esc(b.note)}</div>` : ''}
        <div>${b.cancelled ? '<span class="tag gray">取消済み</span>' : ''}${b.mine ? '<span class="tag">自分の予約</span>' : ''}${calTag(b)}</div></div>
      <div class="actions" style="margin-top:0">
        <button type="button" data-act="openBooking" data-id="${esc(b.id)}"${inDialog ? ' data-swap="1"' : ''}>詳細</button>
        ${b.canEdit && !inDialog ? `<button type="button" data-act="editBooking" data-id="${esc(b.id)}">編集</button>` : ''}
      </div></article>`;
  }

  /* ---------- 予約の詳細・編集 ---------- */
  function calExplain(b) {
    return {
      none: b.cancelled ? 'Google カレンダーには登録されていません。' : 'まだ Google カレンダーに反映していません。必要なら「Google へ反映」を押してください。',
      pending: '反映処理中です。しばらく待ってから「Google の状態を確認」を押してください。',
      synced: b.cancelled ? 'Google カレンダーからも削除済みです。' : '現在の内容で Google カレンダーに反映済みです。',
      outdated: b.cancelled ? '予約は取り消しましたが、Google カレンダーに予定が残っています。「Google へ反映」で削除してください。' : '反映後に予約が変更されました。「Google へ反映」で更新してください。',
      failed: '前回の反映に失敗しました（Google 側は変更されていません）。予約は保存されています。もう一度反映できます。' + (b.calError ? '\n詳細：' + b.calError : ''),
      unknown: '前回の反映結果を確認できませんでした。予約は保存されています。重複を防ぐため自動では再送しません。「Google の状態を確認」で照合してください。',
    }[b.calState] || '';
  }
  function openBookingDetail(b) {
    const eq = equipment(b.equipmentId);
    const cal = S.config.calendarEnabled
      ? `<dt>Google</dt><dd>${calTag(b) || '<span class="tag gray">未反映</span>'}<div class="pre muted">${esc(calExplain(b))}</div></dd>` : '';
    const acts = [];
    if (b.canEdit) acts.push(`<button type="button" class="primary" data-act="editBooking" data-id="${esc(b.id)}">編集</button>`);
    if (b.canCancel) acts.push(`<button type="button" class="danger" data-act="cancelBooking" data-id="${esc(b.id)}">予約を取消</button>`);
    if (b.canSync && ['unknown', 'pending'].indexOf(b.calState) < 0 && !(b.cancelled && b.calState === 'none') && !(b.calState === 'synced')) {
      acts.push(`<button type="button" data-act="syncBooking" data-id="${esc(b.id)}">${b.cancelled ? 'Google から削除' : 'Google へ反映'}</button>`);
    }
    if (b.canSync && b.calState !== 'none') acts.push(`<button type="button" data-act="checkSync" data-id="${esc(b.id)}">Google の状態を確認</button>`);
    openModal('予約の詳細', `
      <dl class="dl">
        <dt>装置</dt><dd>${esc(b.equipmentName)}${eq ? `<div class="muted">${esc(placeName(eq))}</div>` : ''}</dd>
        <dt>予約者</dt><dd>${esc(b.ownerName)}</dd>
        <dt>日時</dt><dd>${esc(fmtRange(b.start, b.end))}<div class="muted">${esc(tzLabel())}</div></dd>
        <dt>備考</dt><dd class="pre">${esc(b.note || 'なし')}</dd>
        <dt>状態</dt><dd>${b.cancelled ? '取消済み' : '有効'}</dd>${cal}
      </dl>
      ${eq && eq.notice ? `<h3 style="margin-top:14px">装置の連絡事項</h3><div class="notice-box">${esc(eq.notice)}</div>` : ''}
      <div class="actions">${acts.join('')}<button type="button" data-close-dialog>閉じる</button></div>`);
  }

  function bookingForm(b, preset) {
    preset = preset || {};
    const list = S.m.equipment;
    const eqId = b ? b.equipmentId : preset.equipmentId || S.filter.equipmentId || '';
    const k = preset.date || (S.view === 'day' || S.view === 'week' ? S.anchor : today());
    const start = b ? toInput(b.start) : `${k}T09:00`;
    const end = b ? toInput(b.end) : `${k}T10:00`;
    openModal(b ? '予約の編集' : '新規予約', `
      <form id="bkForm" class="form-grid" novalidate>
        <label>装置<select name="equipmentId" required>${equipmentOptions(eqId, list, '選択してください')}</select></label>
        <div id="bkNotice"></div>
        <div class="form-row">
          <label>開始（${esc(tzLabel())}）<input type="datetime-local" name="start" value="${start}" required></label>
          <label>終了（${esc(tzLabel())}）<input type="datetime-local" name="end" value="${end}" required></label>
        </div>
        <label>備考・作業内容<textarea name="note" maxlength="1000">${esc(b ? b.note : '')}</textarea></label>
        ${b && !b.mine ? `<p class="muted">予約者：${esc(b.ownerName)}（予約者は変わりません）</p>` : ''}
        <p class="muted">予約者はログイン中のあなた（${esc(S.me.name)}）になります。同じ装置の予約・メンテナンスと重なる時間は登録できません（終了と次の開始が同時刻なら可）。</p>
        <div class="form-msg" role="alert"></div>
        <div class="actions"><button type="submit" class="primary">保存</button><button type="button" data-close-dialog>キャンセル</button></div>
      </form>`);
    const form = $('bkForm');
    form.dataset.rid = newRequestId();
    const sel = form.elements.equipmentId;
    const showNotice = () => {
      const e = equipment(sel.value);
      $('bkNotice').innerHTML = e && e.notice ? `<div class="notice-box"><strong>連絡事項：</strong>${esc(e.notice)}</div>` : '';
    };
    sel.addEventListener('change', showNotice);
    showNotice();
    form.elements.start.addEventListener('change', () => {
      const s = fromInput(form.elements.start.value), e = fromInput(form.elements.end.value);
      if (s && (!e || e <= s)) form.elements.end.value = toInput(iso(Date.parse(s) + 3600000));
    });
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      const msg = form.querySelector('.form-msg');
      const s = fromInput(form.elements.start.value), e = fromInput(form.elements.end.value);
      if (!sel.value) { msg.textContent = '装置を選択してください。'; sel.focus(); return; }
      if (!s || !e) { msg.textContent = '開始と終了の日時を入力してください。'; return; }
      if (e <= s) { msg.textContent = '終了日時は開始日時より後にしてください。'; form.elements.end.focus(); return; }
      const payload = { booking: { equipmentId: sel.value, start: s, end: e, note: form.elements.note.value } };
      if (b) { payload.booking.id = b.id; payload.booking.rev = b.rev; }
      submitWrite(form, 'saveBooking', payload, async d => {
        showUpdated(d.booking);
        setStatus(d.unchanged ? '変更はありませんでした。' : '予約を保存しました。' + (S.config.calendarEnabled && d.booking.calState !== 'none' ? '（Google カレンダーは「Google へ反映」で更新されます）' : ''));
        if (S.tab === 'bookings') loadView(); else renderPage();
      });
    });
  }

  /** 保存・取消の結果を、サーバーからの再読み込みを待たずに表示へ反映 */
  function showUpdated(b) {
    if (!b || S.tab !== 'bookings') return;
    S.cache.bookings.set(b.id, b);
    if (S.rerender) S.rerender();
  }

  async function doCancel(b) {
    if (!(await confirmDialog('予約の取消', `${b.equipmentName}\n${fmtRange(b.start, b.end)}\n予約者：${b.ownerName}\n\nこの予約を取り消しますか？` +
      (S.config.calendarEnabled && ['synced', 'outdated'].indexOf(b.calState) >= 0 ? '\n（Google カレンダーの予定は、取消後に「Google から削除」を押すと削除されます）' : ''), '取り消す', true))) return;
    try {
      const d = await api('cancelBooking', { id: b.id, rev: b.rev }, newRequestId());
      closeModal();
      showUpdated(d.booking);
      setStatus('予約を取り消しました。');
      if (S.tab === 'bookings') loadView(); else renderPage();
      if (S.config.calendarEnabled && d.booking.calState === 'outdated') setStatus('予約を取り消しました。Google カレンダーに予定が残っています。予約の詳細から「Google から削除」を押してください。', 'warn');
    } catch (e) {
      openModal('予約の取消', `<p class="form-msg">${errorHtml(e)}</p><div class="actions"><button type="button" data-close-dialog>閉じる</button></div>`);
    }
  }

  async function doSync(b, check) {
    const action = check ? 'checkSync' : 'syncBooking';
    if (!check && !(await confirmDialog('Google カレンダーへの反映',
      `${b.cancelled ? '共通 Google カレンダーからこの予約の予定を削除します。' : `共通 Google カレンダーに「${b.equipmentName}｜${b.ownerName}」として反映します。`}\n反映は研究室共用アカウントの権限で行われます。`, b.cancelled ? '削除する' : '反映する'))) return;
    openModal('Google カレンダー', '<p>処理しています…</p>');
    try {
      const d = await api(action, { id: b.id, rev: b.rev });
      showUpdated(d.booking);
      const kind = ['failed', 'unknown'].indexOf(d.result) >= 0 ? 'error' : d.result === 'outdated' ? 'warn' : '';
      setStatus(d.message + (d.google ? `\nGoogle 上の予定：${d.google.summary}（${fmtRange(d.google.start, d.google.end)}）` : ''), kind);
      openBookingDetail(d.booking);
      if (S.tab === 'bookings') loadView(); else if (S.tab === 'calendar') renderPage();
    } catch (e) {
      openModal('Google カレンダー', `<p class="form-msg">${errorHtml(e)}</p><div class="actions"><button type="button" data-close-dialog>閉じる</button></div>`);
    }
  }

  /* ================= 装置・連絡事項 ================= */
  function renderEquipmentPage() {
    const f = S.eqFilter;
    const rooms = S.m.rooms.filter(r => !f.buildingId || r.buildingId === f.buildingId);
    const list = S.m.equipment.filter(e => (!f.buildingId || e.buildingId === f.buildingId) && (!f.roomId || e.roomId === f.roomId))
      .sort((a, b) => placeName(a).localeCompare(placeName(b), 'ja') || a.name.localeCompare(b.name, 'ja'));
    $('page').innerHTML = `
      <div class="page-head"><h1>装置・連絡事項</h1>${S.me.isAdmin ? '<button type="button" class="primary" data-act="newEquipment">＋ 装置を登録</button>' : ''}</div>
      <div class="filter-grid card" style="margin-bottom:12px">
        <label>建物<select id="eqB">${options(S.m.buildings, f.buildingId, 'すべての建物')}</select></label>
        <label>部屋<select id="eqR">${options(rooms, f.roomId, 'すべての部屋')}</select></label>
      </div>
      ${list.length ? '<div class="cards">' + list.map(e => `
        <article class="card">
          <h3>${esc(e.name)}</h3>
          <div class="muted">${esc(placeName(e) || '設置場所未設定')}</div>
          <dl class="dl" style="margin-top:8px">
            <dt>メーカー</dt><dd>${esc(e.manufacturer || '—')}</dd><dt>型番</dt><dd>${esc(e.model || '—')}</dd>
            <dt>装置管理者</dt><dd>${esc(e.managerName || '未指定')}</dd>
            ${e.coManagerNames.length ? `<dt>共同管理者</dt><dd>${e.coManagerNames.map(esc).join('、')}</dd>` : ''}
          </dl>
          ${e.myRole ? `<p><span class="tag">${e.myRole === 'manager' ? 'あなたは装置管理者です' : 'あなたは共同管理者です'}</span></p>` : ''}
          <div class="notice-box" style="margin-top:8px">${esc(e.notice || '連絡事項はありません。')}</div>
          <div class="actions">
            <button type="button" class="primary" data-act="newBookingFor" data-eq="${esc(e.id)}" data-k="${today()}">この装置を予約</button>
            <button type="button" data-act="viewEqBookings" data-eq="${esc(e.id)}">予約を見る</button>
            ${e.canEditNotice ? `<button type="button" data-act="editNotice" data-id="${esc(e.id)}">連絡事項を編集</button>` : ''}
            ${S.me.isAdmin ? `<button type="button" data-act="editEquipment" data-id="${esc(e.id)}">編集</button><button type="button" class="danger" data-act="deleteEquipment" data-id="${esc(e.id)}">削除</button>` : ''}
          </div>
        </article>`).join('') + '</div>' : '<p class="empty">装置が登録されていません。</p>'}`;
    $('eqB').addEventListener('change', e => { f.buildingId = e.target.value; f.roomId = ''; renderEquipmentPage(); $('eqB').focus(); });
    $('eqR').addEventListener('change', e => { f.roomId = e.target.value; renderEquipmentPage(); $('eqR').focus(); });
  }

  function equipmentForm(e) {
    const activeUsers = S.m.users.filter(u => u.status === 'active');
    const userOpts = (sel, empty) => `<option value="">${empty}</option>` + activeUsers.map(u => `<option value="${esc(u.id)}"${u.id === sel ? ' selected' : ''}>${esc(u.name)}（${esc(u.email || '')}）</option>`).join('');
    const bId = e ? e.buildingId : '';
    openModal(e ? '装置の編集' : '装置の登録', `
      <form id="eqForm" class="form-grid" novalidate>
        <label>装置名<input name="name" required maxlength="100" value="${esc(e ? e.name : '')}"></label>
        <div class="form-row">
          <label>メーカー<input name="manufacturer" maxlength="100" value="${esc(e ? e.manufacturer : '')}"></label>
          <label>型番<input name="model" maxlength="100" value="${esc(e ? e.model : '')}"></label>
        </div>
        <div class="form-row">
          <label>建物<select name="buildingId" required>${options(S.m.buildings, bId, '選択してください')}</select></label>
          <label>部屋<select name="roomId" required>${options(S.m.rooms.filter(r => r.buildingId === bId), e ? e.roomId : '', bId ? '選択してください' : '先に建物を選択')}</select></label>
        </div>
        <p class="muted">建物・部屋の選択肢は「建物・部屋」画面で登録します。</p>
        <label>装置管理者（主担当・1名）<select name="managerId">${userOpts(e ? e.managerId : '', '未指定')}</select></label>
        <div><strong>共同管理者</strong><div id="coRows"></div><button type="button" id="addCo" style="margin-top:8px">＋ 共同管理者を追加</button></div>
        <p class="muted">装置管理者：担当装置の予約の編集・取消、連絡事項、メンテナンス。共同管理者：連絡事項、メンテナンス。どちらもシステム全体の編集権限は付きません。</p>
        <label>連絡事項<textarea name="notice" maxlength="3000">${esc(e ? e.notice : '')}</textarea></label>
        <div class="form-msg" role="alert"></div>
        <div class="actions"><button type="submit" class="primary">保存</button><button type="button" data-close-dialog>キャンセル</button></div>
      </form>`);
    const form = $('eqForm');
    form.dataset.rid = newRequestId();
    form.elements.buildingId.addEventListener('change', () => {
      form.elements.roomId.innerHTML = options(S.m.rooms.filter(r => r.buildingId === form.elements.buildingId.value), '', '選択してください');
    });
    const addRow = val => {
      const row = document.createElement('div');
      row.className = 'co-row';
      row.innerHTML = `<label>共同管理者<select name="co">${userOpts(val || '', '選択してください')}</select></label><button type="button" class="danger">外す</button>`;
      row.querySelector('button').onclick = () => row.remove();
      $('coRows').append(row);
      return row;
    };
    (e ? e.coManagerIds : []).forEach(addRow);
    $('addCo').onclick = () => addRow('').querySelector('select').focus();
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      const fd = new FormData(form);
      const payload = {
        name: fd.get('name'), manufacturer: fd.get('manufacturer'), model: fd.get('model'), buildingId: fd.get('buildingId'),
        roomId: fd.get('roomId'), managerId: fd.get('managerId'), coManagerIds: fd.getAll('co').filter(Boolean), notice: fd.get('notice'),
      };
      if (e) { payload.id = e.id; payload.rev = e.rev; }
      submitWrite(form, 'saveEquipment', payload, async () => { await refreshMasters(); renderPage(); setStatus('装置を保存しました。'); });
    });
  }
  function noticeForm(e) {
    openModal(`連絡事項の編集：${e.name}`, `
      <form id="ntForm" class="form-grid" novalidate>
        <label>連絡事項<textarea name="notice" maxlength="3000" style="min-height:180px">${esc(e.notice)}</textarea></label>
        <div class="form-msg" role="alert"></div>
        <div class="actions"><button type="submit" class="primary">保存</button><button type="button" data-close-dialog>キャンセル</button></div>
      </form>`);
    const form = $('ntForm');
    form.dataset.rid = newRequestId();
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      submitWrite(form, 'saveEquipmentNotice', { id: e.id, rev: e.rev, notice: form.elements.notice.value }, async () => { await refreshMasters(); renderPage(); setStatus('連絡事項を保存しました。'); });
    });
  }

  /* ================= メンテナンス ================= */
  async function renderMaintenancePage() {
    const can = S.m.equipment.some(e => e.canMaintain);
    $('page').innerHTML = `
      <div class="page-head"><h1>メンテナンス</h1>${can ? '<button type="button" class="primary" data-act="newMaint">＋ メンテナンスを登録</button>' : ''}</div>
      <p class="muted">メンテナンス期間中はその装置の新規予約・予約変更ができません。既存の予約と重なるメンテナンスは登録できません（予約が自動で取り消されることはありません）。</p>
      <label class="check"><input type="checkbox" id="mPast"${S.maintPast ? ' checked' : ''}>過去90日分も表示</label>
      <div id="mList"><p class="muted">読み込み中…</p></div>`;
    $('mPast').addEventListener('change', e => { S.maintPast = e.target.checked; renderMaintenancePage(); });
    try {
      const d = await api('listMaintenance', S.maintPast ? { fromUtc: iso(Date.now() - 90 * 86400000) } : {});
      S.cache.maint = d.items;
      $('mList').innerHTML = d.items.length ? '<div class="cards">' + d.items.map((m, i) => `
        <article class="card"><h3>${esc(m.equipmentName)}</h3><p>${esc(fmtRange(m.start, m.end))}</p><p class="pre">${esc(m.content)}</p>
          ${m.canEdit ? `<div class="actions"><button type="button" data-act="editMaint" data-i="${i}">編集</button><button type="button" class="danger" data-act="deleteMaint" data-i="${i}">削除</button></div>` : ''}
        </article>`).join('') + '</div>' : '<p class="empty">予定されているメンテナンスはありません。</p>';
    } catch (e) {
      $('mList').innerHTML = `<p class="status error">${esc(e.message)}</p>`;
    }
  }
  function maintForm(m) {
    const list = S.m.equipment.filter(e => e.canMaintain);
    const k = today();
    openModal(m ? 'メンテナンスの編集' : 'メンテナンスの登録', `
      <form id="mForm" class="form-grid" novalidate>
        <label>装置<select name="equipmentId" required>${equipmentOptions(m ? m.equipmentId : '', list, '選択してください')}</select></label>
        <div class="form-row">
          <label>開始（${esc(tzLabel())}）<input type="datetime-local" name="start" value="${m ? toInput(m.start) : k + 'T09:00'}" required></label>
          <label>終了（${esc(tzLabel())}）<input type="datetime-local" name="end" value="${m ? toInput(m.end) : k + 'T17:00'}" required></label>
        </div>
        <label>内容<textarea name="content" maxlength="1000" required>${esc(m ? m.content : '')}</textarea></label>
        <div class="form-msg" role="alert"></div>
        <div class="actions"><button type="submit" class="primary">保存</button><button type="button" data-close-dialog>キャンセル</button></div>
      </form>`);
    const form = $('mForm');
    form.dataset.rid = newRequestId();
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      const s = fromInput(form.elements.start.value), e = fromInput(form.elements.end.value);
      const msg = form.querySelector('.form-msg');
      if (!form.elements.equipmentId.value) { msg.textContent = '装置を選択してください。'; return; }
      if (!s || !e || e <= s) { msg.textContent = '終了日時は開始日時より後にしてください。'; return; }
      if (!form.elements.content.value.trim()) { msg.textContent = '内容を入力してください。'; return; }
      const p = { maintenance: { equipmentId: form.elements.equipmentId.value, start: s, end: e, content: form.elements.content.value } };
      if (m) { p.maintenance.id = m.id; p.maintenance.rev = m.rev; }
      submitWrite(form, 'saveMaintenance', p, async () => { renderPage(); setStatus('メンテナンスを保存しました。'); });
    });
  }

  /* ================= Google カレンダー ================= */
  async function renderCalendarPage() {
    if (!S.calFrom) S.calFrom = today();
    $('page').innerHTML = `
      <div class="page-head"><h1>Google カレンダー連携</h1></div>
      <div class="card">
        <ul style="margin:0;padding-left:1.2em">
          <li>正式な予約記録は予約システムです。共通 Google カレンダーには、「Google へ反映」を押した予約だけが「装置名｜利用者名」で登録されます。</li>
          <li>反映は研究室共用アカウントの権限で行われます。利用者が自分のカレンダーへのアクセスを許可する必要はありません。</li>
          <li>Google カレンダー側で直接変更・削除した内容は、予約システムには取り込まれません。</li>
          <li>共通カレンダーの他の予定は参照用で、<strong>予約の重複判定には含まれません</strong>。</li>
          <li>反映結果が「不明」の予約は自動で再送しません。予約の詳細の「Google の状態を確認」で照合してから、必要なら再度反映してください。</li>
        </ul>
      </div>
      <h2 style="margin:18px 0 8px">反映が必要な予約</h2>
      <div id="attn"><p class="muted">読み込み中…</p></div>
      <h2 style="margin:18px 0 8px">共通カレンダーの予定（参照・2週間）</h2>
      <div class="cal-head"><label>開始日<input type="date" id="calFrom" value="${S.calFrom}"></label></div>
      <div id="extList"><p class="muted">読み込み中…</p></div>`;
    $('calFrom').addEventListener('change', e => { if (e.target.value) { S.calFrom = e.target.value; renderCalendarPage(); } });
    try {
      const d = await api('queryBookings', { filter: { status: 'all', calAttention: true }, pageSize: 100, order: 'start' });
      S.cache.bookings = new Map(d.items.map(b => [b.id, b]));
      $('attn').innerHTML = d.items.length ? '<div class="list">' + d.items.map(b => bookingCard(b, false)).join('') + '</div>' : '<p class="empty">ありません。</p>';
    } catch (e) { $('attn').innerHTML = `<p class="status error">${esc(e.message)}</p>`; }
    try {
      const x = await api('readCalendar', { start: iso(zoned(S.calFrom)), end: iso(zoned(addDays(S.calFrom, 14))) });
      $('extList').innerHTML = x.items.length ? '<div class="list">' + x.items.map(ev => `<div class="card"><strong>${esc(ev.title)}</strong><div>${esc(ev.allDay ? fmtDay(keyOf(Date.parse(ev.start))) + ' 終日' : fmtRange(ev.start, ev.end))}</div></div>`).join('') + '</div>' +
        (x.truncated ? '<p class="muted">多いため一部のみ表示しています。</p>' : '') : '<p class="empty">この期間の予定はありません。</p>';
    } catch (e) { $('extList').innerHTML = `<p class="status error">${esc(e.message)}</p>`; }
  }

  /* ================= 利用者（システム管理者） ================= */
  function renderUsersPage() {
    const roles = id => S.m.equipment.filter(e => e.managerId === id).map(e => e.name + '（装置管理者）')
      .concat(S.m.equipment.filter(e => (e.coManagerIds || []).indexOf(id) >= 0).map(e => e.name + '（共同管理者）'));
    const list = [...S.m.users].sort((a, b) => a.name.localeCompare(b.name, 'ja'));
    $('page').innerHTML = `
      <div class="page-head"><h1>利用者</h1><button type="button" class="primary" data-act="newUser">＋ 利用者を登録</button></div>
      <p class="muted">登録した Google アカウントで初めてログインした時点で本人と紐付きます。予約者の表示には役職ではなく氏名を使います。</p>
      <div class="cards">${list.map(u => `
        <article class="card"><h3>${esc(u.name)}</h3><div class="muted">${esc(u.email)}</div>
          <p>${u.role === 'admin' ? '<span class="tag">システム管理者</span>' : '<span class="tag gray">一般利用者</span>'}
             ${u.status === 'active' ? '' : '<span class="tag err">利用停止中</span>'}${u.linked ? '' : '<span class="tag warn">未ログイン</span>'}
             ${u.id === S.me.id ? '<span class="tag">あなた</span>' : ''}</p>
          ${roles(u.id).length ? `<p class="muted">担当：${roles(u.id).map(esc).join('、')}</p>` : ''}
          <div class="actions">
            <button type="button" data-act="editUser" data-id="${esc(u.id)}">編集</button>
            ${u.id !== S.me.id ? `<button type="button" data-act="toggleUser" data-id="${esc(u.id)}">${u.status === 'active' ? '利用停止' : '利用再開'}</button>
            <button type="button" class="danger" data-act="deleteUser" data-id="${esc(u.id)}">削除</button>` : ''}
          </div></article>`).join('')}</div>`;
  }
  function userForm(u) {
    openModal(u ? '利用者の編集' : '利用者の登録', `
      <form id="uForm" class="form-grid" novalidate>
        <label>氏名（予約者として表示されます）<input name="name" required maxlength="100" value="${esc(u ? u.name : '')}" autocomplete="off"></label>
        <label>Google アカウントのメールアドレス<input name="email" type="email" required maxlength="254" value="${esc(u ? u.email : '')}" autocomplete="off" inputmode="email"></label>
        ${u && u.linked ? '<p class="muted">メールアドレスを変更すると Google アカウントとの紐付けが解除され、次回ログイン時に新しいアドレスで紐付け直します。</p>' : ''}
        <label>システム権限<select name="role"><option value="member">一般利用者</option><option value="admin"${u && u.role === 'admin' ? ' selected' : ''}>システム管理者</option></select></label>
        <p class="muted">システム管理者は利用者・全装置・全予約・メンテナンス・建物・部屋を管理できます。装置ごとの担当は「装置・連絡事項」で指定します。</p>
        <div class="form-msg" role="alert"></div>
        <div class="actions"><button type="submit" class="primary">保存</button><button type="button" data-close-dialog>キャンセル</button></div>
      </form>`);
    const form = $('uForm');
    form.dataset.rid = newRequestId();
    form.addEventListener('submit', ev => {
      ev.preventDefault();
      const p = { name: form.elements.name.value, email: form.elements.email.value, role: form.elements.role.value };
      if (u) { p.id = u.id; p.rev = u.rev; }
      submitWrite(form, 'saveUser', p, async () => {
        await refreshMasters();
        $('whoName').textContent = S.me.name + (S.me.isAdmin ? '（システム管理者）' : '');
        renderPage();
        setStatus('利用者を保存しました。');
      });
    });
  }

  /* ================= 建物・部屋（システム管理者） ================= */
  function renderPlacesPage() {
    $('page').innerHTML = `
      <div class="page-head"><h1>建物・部屋</h1><button type="button" class="primary" data-act="newBuilding">＋ 建物を登録</button></div>
      <p class="muted">同じ部屋名を別の建物に登録できます（同じ建物内での重複は不可）。装置が登録されている建物・部屋は削除できません。</p>
      ${S.m.buildings.length ? '<div class="cards">' + [...S.m.buildings].sort((a, b) => a.name.localeCompare(b.name, 'ja')).map(b => {
        const rooms = S.m.rooms.filter(r => r.buildingId === b.id).sort((x, y) => x.name.localeCompare(y.name, 'ja'));
        const eqCount = r => S.m.equipment.filter(e => e.roomId === r.id).length;
        return `<article class="card"><h3>${esc(b.name)}</h3>
          <div class="actions" style="margin-top:4px"><button type="button" data-act="editBuilding" data-id="${esc(b.id)}">名前を編集</button><button type="button" class="danger" data-act="deleteBuilding" data-id="${esc(b.id)}">削除</button></div>
          <h4 style="margin:12px 0 4px">部屋</h4>
          ${rooms.length ? '<ul style="padding-left:1.1em;margin:0">' + rooms.map(r => `<li style="margin-bottom:6px">${esc(r.name)} <span class="muted">装置${eqCount(r)}台</span>
            <span class="actions" style="display:inline-flex;margin:0 0 0 6px"><button type="button" data-act="editRoom" data-id="${esc(r.id)}">編集</button><button type="button" class="danger" data-act="deleteRoom" data-id="${esc(r.id)}">削除</button></span></li>`).join('') + '</ul>' : '<p class="muted">部屋がありません。</p>'}
          <div class="actions"><button type="button" data-act="newRoom" data-b="${esc(b.id)}">＋ 部屋を追加</button></div></article>`;
      }).join('') + '</div>' : '<p class="empty">建物が登録されていません。</p>'}`;
  }
  function nameForm(title, label, value, extraHtml, submit) {
    openModal(title, `<form id="nmForm" class="form-grid" novalidate>${extraHtml || ''}
      <label>${esc(label)}<input name="name" required maxlength="100" value="${esc(value || '')}"></label>
      <div class="form-msg" role="alert"></div>
      <div class="actions"><button type="submit" class="primary">保存</button><button type="button" data-close-dialog>キャンセル</button></div></form>`);
    const form = $('nmForm');
    form.dataset.rid = newRequestId();
    form.addEventListener('submit', ev => { ev.preventDefault(); submit(form); });
  }
  const afterMaster = msg => async () => { await refreshMasters(); renderPage(); setStatus(msg); };

  /* ================= 操作の振り分け（クリック） ================= */
  const findBooking = id => S.cache.bookings.get(id);
  const ACT = {
    demoLogin: async d => {
      try { saveSession(DEMO.login(d.id)); await start(); } catch (e) { $('loginMessage').textContent = e.message; }
    },
    tab: d => {
      S.tab = d.tab; setStatus('');
      if ($('drawer').open) $('drawer').close();
      renderNav(); renderPage();
      $('main').focus({ preventScroll: true });
      window.scrollTo({ top: 0 });
    },
    view: d => {
      S.view = d.v; S.page = 0;
      document.querySelectorAll('.viewbar button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === S.view)));
      loadView();
    },
    shift: d => {
      const v = Number(d.v);
      if (S.view === 'month') {
        if (!v) S.anchor = today();
        else { const [y, m] = S.anchor.split('-').map(Number); S.anchor = new Date(Date.UTC(y, m - 1 + v, 1)).toISOString().slice(0, 10); }
      } else S.anchor = v ? addDays(S.anchor, v) : today();
      loadView();
    },
    page: d => { S.page = Math.max(0, S.page + Number(d.v)); loadView(); $('viewArea').scrollIntoView({ block: 'start' }); },
    reload: () => loadView(),
    resetFilter: () => { S.filter = defaultFilter(); S.page = 0; renderFilterGrid(); loadView(); },
    toggleExt: (d, el) => { S.showExternal = el.checked; loadView(); },
    gotoDay: d => {
      closeModal(); S.anchor = d.k; S.view = 'day';
      if (S.tab !== 'bookings') { S.tab = 'bookings'; renderNav(); renderPage(); return; }
      document.querySelectorAll('.viewbar button').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.v === 'day')));
      loadView();
    },
    openDay: d => openDay(d.k),
    openBooking: d => { const b = findBooking(d.id); if (b) openBookingDetail(b); },
    openMaint: d => {
      const m = S.cache.maint[d.i];
      if (m) openModal('メンテナンス', `<dl class="dl"><dt>装置</dt><dd>${esc(m.equipmentName)}</dd><dt>日時</dt><dd>${esc(fmtRange(m.start, m.end))}</dd><dt>内容</dt><dd class="pre">${esc(m.content)}</dd></dl><p class="muted">この期間は予約できません。</p><div class="actions">${m.canEdit ? `<button type="button" data-act="editMaint" data-i="${d.i}">編集</button>` : ''}<button type="button" data-close-dialog>閉じる</button></div>`);
    },
    openExt: d => {
      const x = S.cache.ext[d.i];
      if (x) openModal('Google カレンダーの予定', `<dl class="dl"><dt>件名</dt><dd>${esc(x.title)}</dd><dt>日時</dt><dd>${esc(x.allDay ? fmtDay(keyOf(Date.parse(x.start))) + ' 終日' : fmtRange(x.start, x.end))}</dd></dl><p class="muted">共通カレンダーの予定です（参照のみ）。予約の重複判定には含まれません。</p><div class="actions"><button type="button" data-close-dialog>閉じる</button></div>`);
    },
    newBooking: () => bookingForm(null, {}),
    newBookingOn: d => bookingForm(null, { date: d.k }),
    newBookingFor: d => bookingForm(null, { equipmentId: d.eq, date: d.k }),
    editBooking: d => { const b = findBooking(d.id); if (b) bookingForm(b); },
    cancelBooking: d => { const b = findBooking(d.id); if (b) doCancel(b); },
    syncBooking: d => { const b = findBooking(d.id); if (b) doSync(b, false); },
    checkSync: d => { const b = findBooking(d.id); if (b) doSync(b, true); },
    viewEqBookings: d => {
      S.filter = defaultFilter(); S.filter.equipmentId = d.eq; S.view = 'equip'; S.tab = 'bookings'; S.page = 0; S.filtersOpen = false;
      renderNav(); renderPage();
    },
    newEquipment: () => equipmentForm(null),
    editEquipment: d => equipmentForm(equipment(d.id)),
    editNotice: d => noticeForm(equipment(d.id)),
    deleteEquipment: async d => {
      const e = equipment(d.id);
      if (!(await confirmDialog('装置の削除', `「${e.name}」を削除しますか？\n過去の予約履歴は残ります。今後の予約・メンテナンスがある場合は削除できません。`, '削除する', true))) return;
      closeModal();
      simpleAction(async () => { await api('deleteEquipment', { id: e.id, rev: e.rev }, newRequestId()); await refreshMasters(); renderPage(); }, '装置を削除しました。');
    },
    newMaint: () => maintForm(null),
    editMaint: d => maintForm(S.cache.maint[d.i]),
    deleteMaint: async d => {
      const m = S.cache.maint[d.i];
      if (!(await confirmDialog('メンテナンスの削除', `${m.equipmentName}\n${fmtRange(m.start, m.end)}\n${m.content}\n\n削除しますか？`, '削除する', true))) return;
      closeModal();
      simpleAction(async () => { await api('deleteMaintenance', { id: m.id, rev: m.rev }, newRequestId()); renderPage(); }, 'メンテナンスを削除しました。');
    },
    newUser: () => userForm(null),
    editUser: d => userForm(S.m.users.find(u => u.id === d.id)),
    toggleUser: async d => {
      const u = S.m.users.find(x => x.id === d.id);
      const to = u.status === 'active' ? 'suspended' : 'active';
      if (!(await confirmDialog(to === 'active' ? '利用再開' : '利用停止', `${u.name} さんを${to === 'active' ? '利用再開' : '利用停止'}にしますか？` + (to === 'suspended' ? '\n利用停止中はログインできません（予約履歴は残ります）。' : ''), to === 'active' ? '再開する' : '停止する', to !== 'active'))) return;
      closeModal();
      simpleAction(async () => { await api('setUserStatus', { id: u.id, rev: u.rev, status: to }, newRequestId()); await refreshMasters(); renderPage(); }, '利用状態を変更しました。');
    },
    deleteUser: async d => {
      const u = S.m.users.find(x => x.id === d.id);
      if (!(await confirmDialog('利用者の削除', `${u.name} さんを削除しますか？\n過去の予約には氏名が残ります。装置の担当者に指定されている場合は削除できません。`, '削除する', true))) return;
      closeModal();
      simpleAction(async () => { await api('deleteUser', { id: u.id, rev: u.rev }, newRequestId()); await refreshMasters(); renderPage(); }, '利用者を削除しました。');
    },
    newBuilding: () => nameForm('建物の登録', '建物名', '', '', f => submitWrite(f, 'saveBuilding', { name: f.elements.name.value }, afterMaster('建物を登録しました。'))),
    editBuilding: d => {
      const b = building(d.id);
      nameForm('建物名の編集', '建物名', b.name, '', f => submitWrite(f, 'saveBuilding', { id: b.id, rev: b.rev, name: f.elements.name.value }, afterMaster('建物を保存しました。')));
    },
    deleteBuilding: async d => {
      const b = building(d.id);
      if (!(await confirmDialog('建物の削除', `「${b.name}」を削除しますか？`, '削除する', true))) return;
      closeModal();
      simpleAction(async () => { await api('deleteBuilding', { id: b.id, rev: b.rev }, newRequestId()); await refreshMasters(); renderPage(); }, '建物を削除しました。');
    },
    newRoom: d => nameForm('部屋の登録', '部屋名', '', `<label>建物<select name="buildingId">${options(S.m.buildings, d.b)}</select></label>`,
      f => submitWrite(f, 'saveRoom', { buildingId: f.elements.buildingId.value, name: f.elements.name.value }, afterMaster('部屋を登録しました。'))),
    editRoom: d => {
      const r = room(d.id);
      nameForm('部屋の編集', '部屋名', r.name, `<label>建物<select name="buildingId">${options(S.m.buildings, r.buildingId)}</select></label>`,
        f => submitWrite(f, 'saveRoom', { id: r.id, rev: r.rev, buildingId: f.elements.buildingId.value, name: f.elements.name.value }, afterMaster('部屋を保存しました。')));
    },
    deleteRoom: async d => {
      const r = room(d.id);
      if (!(await confirmDialog('部屋の削除', `「${r.name}」を削除しますか？`, '削除する', true))) return;
      closeModal();
      simpleAction(async () => { await api('deleteRoom', { id: r.id, rev: r.rev }, newRequestId()); await refreshMasters(); renderPage(); }, '部屋を削除しました。');
    },
  };

  document.addEventListener('click', e => {
    const close = e.target.closest('[data-close-dialog]');
    if (close) { const dlg = close.closest('dialog'); if (dlg) dlg.close(); return; }
    const t = e.target.closest('[data-act]');
    if (!t || t.tagName === 'INPUT') return;
    const fn = ACT[t.dataset.act];
    if (fn) { e.preventDefault(); fn(t.dataset, t); }
  });
  document.addEventListener('change', e => {
    const t = e.target.closest('input[data-act]');
    if (t && ACT[t.dataset.act]) ACT[t.dataset.act](t.dataset, t);
  });
  // ダイアログの外側（背景）を押したら閉じる
  for (const id of ['drawer', 'modal']) {
    $(id).addEventListener('click', e => {
      if (e.target !== $(id)) return;
      const r = $(id).getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) $(id).close();
    });
  }
  $('menuButton').addEventListener('click', () => { $('drawer').showModal(); $('menuButton').setAttribute('aria-expanded', 'true'); const c = $('drawerNav').querySelector('[aria-current]'); if (c) c.focus(); });
  $('drawer').addEventListener('close', () => { $('menuButton').setAttribute('aria-expanded', 'false'); if (!$('app').hidden && document.activeElement === document.body) $('menuButton').focus(); });
  $('logoutButton').addEventListener('click', logout);
  window.matchMedia('(max-width: 760px)').addEventListener('change', () => { if (S.rerender) S.rerender(); else if (S.tab === 'bookings' && $('viewArea')) loadView(); });

  /* ================= 起動 ================= */
  (async function boot() {
    let saved = null;
    saved = store.get('lr_session');
    if (!saved) { try { saved = JSON.parse(sessionStorage.getItem('lr_session') || 'null'); } catch (e) { saved = null; } }
    if (saved && saved.session && Date.parse(saved.expiresAt) > Date.now()) {
      S.session = saved.session;
      try { await start(); return; } catch (e) {
        if (e.code === 'NETWORK') { showLogin(e.message + ' 再読み込みしてください。', false); return; }
        clearSession();
      }
    }
    showLogin('', true);
  })();

  window.LabReserveApp = { state: S, zoned, keyOf, fmtRange, start }; // テスト用
})();
