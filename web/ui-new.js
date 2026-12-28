// Layout of the interface: menu, pages, right column (alarms, events), details of a service, phone tabs.
// It moves the existing elements of index.html (same ids, same handlers, same locks) into it: app.js stays
// the only place that acts on the server. Phones (<= 820 px): same pages, with tabs at the bottom, a "More"
// sheet, cards and a full screen service. Checklist of the redesign: tools/ui-redesign/CHECKLIST.md.
(() => {
  const byId = (id) => document.getElementById(id);
  const el = (tag, cls, html) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html !== undefined) n.innerHTML = html;
    return n;
  };
  const pref = (k, v) => {
    try {
      if (v === undefined) return localStorage.getItem(k);
      localStorage.setItem(k, v);
    } catch { /* storage blocked */ }
    return null;
  };
  // texts: written only when they change (the i18n observer and the browser have nothing to do otherwise)
  const setHtml = (n, html) => { if (n._last !== html) { n.innerHTML = html; n._last = html; } };

  // ── Layout ───────────────────────────────────────────────────────────────
  const icon = (paths) => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
  const nav = el('nav', 'nx-nav');
  nav.setAttribute('aria-label', 'Main menu');
  const btnServices = el('button', 'tool nx-current', `${icon('<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>')}<span class="nx-label">Services</span>`);
  const btnMultiplex = el('button', 'tool', `${icon('<circle cx="12" cy="9" r="2"/><path d="M12 11v10M8 21h8M7.5 13.5a6.4 6.4 0 0 1 0-9M16.5 13.5a6.4 6.4 0 0 0 0-9M4.6 16.4a10.5 10.5 0 0 1 0-14.8M19.4 16.4a10.5 10.5 0 0 0 0-14.8"/>')}<span class="nx-label">Multiplex</span>`);
  const btnOverview = el('button', 'tool nx-overview', `${icon('<path d="M4 4h7v9H4zM13 4h7v5h-7zM13 11h7v9h-7zM4 15h7v5H4z"/>')}<span class="nx-label">Supervision</span>`);
  btnServices.type = btnMultiplex.type = btnOverview.type = 'button';
  const navFoot = el('div', 'nx-foot');
  // existing buttons, in the order of the menu
  const NAV_ORDER = ['btnPlayer', 'btnLevels', 'btnSlides', 'btnSpi', 'btnLogs', 'btnTelegram', 'btnAbout', 'btnDablin', 'btnAuthTile'];
  const FOOT_ORDER = ['btnSignOut', 'btnLegal'];

  const shell = el('div', 'nx-shell');
  const center = el('div', 'nx-center');
  const cuCard = el('section', 'nx-cu', '<div class="nx-cu-head"><b>Capacity map</b><span class="muted nx-cu-free"></span></div><div class="nx-cu-bar"></div>');
  const side = el('aside', 'nx-side',
    '<section class="nx-box"><h2>Active alarms <span class="nx-count" hidden></span></h2><div class="nx-alarms"></div></section>'
    + '<section class="nx-box nx-events-box"><div class="nx-box-head"><h2>Recent events</h2><button type="button" class="nx-link" data-nx="logs">Open the log</button></div><div class="nx-events"></div></section>');
  const sideToggle = el('button', 'nx-side-toggle', `${icon('<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M15 4v16"/>')}<span class="nx-alarm-pill" hidden></span>`);
  sideToggle.type = 'button';
  sideToggle.title = 'Show / hide the alarms and events column';
  // details of the selected service (click on its row): what the table does not show, its actions, its events
  const detail = el('aside', 'nx-detail',
    '<div class="nx-d-head"><div><h2 class="ps nx-d-name"></h2><div class="ps muted nx-d-long"></div></div><button type="button" class="nx-d-close" data-nx="close" title="Close" aria-label="Close">✕</button></div>'
    + '<div class="nx-d-scroll"><img class="nx-d-slide" alt="" hidden><div class="nx-d-actions"></div><div class="nx-d-info"></div><div class="svcinfo-sec">Recent events</div><div class="nx-events nx-d-events"></div></div>');
  // on a phone the details fill the screen: the two usual actions stay at the bottom of it
  const detailBar = el('div', 'nx-d-bar');
  detail.append(detailBar);

  // ── Phones: tabs at the bottom, the rest of the menu in a sheet ("More"), alarms and events on their own page ──
  const phone = window.matchMedia('(max-width: 820px)');
  const spriteIcon = (id) => `<svg class="i" aria-hidden="true"><use href="#${id}"/></svg>`;
  const tabs = el('nav', 'nx-tabs');
  tabs.setAttribute('aria-label', 'Main menu');
  const tab = (key, ic, label) => {
    const b = el('button', 'nx-tab', `${ic}<span>${label}</span>`);
    b.type = 'button';
    b.dataset.tab = key;
    tabs.append(b);
    return b;
  };
  const alarmsDlg = el('dialog', 'modal nx-alarms-dlg', '<div class="modal-body"></div>');
  alarmsDlg.id = 'dlgAlarms';
  alarmsDlg.setAttribute('aria-label', 'Alarms');
  document.body.append(alarmsDlg);
  // Supervision: the state cards, the transmitters (with the start at boot button) and the capacity map
  const overviewDlg = el('dialog', 'modal', '<div class="modal-body"><div class="modal-head"><div><div class="modal-title">Supervision</div><div class="modal-sub nx-ens"><b class="ps"></b> <span></span></div></div></div></div>');
  overviewDlg.id = 'dlgOverview';
  overviewDlg.setAttribute('aria-label', 'Supervision');
  document.body.append(overviewDlg);
  const txCard = el('section', 'nx-cu nx-tx', '<div class="nx-cu-head"><b>Transmitters</b><span class="nx-net" title="Payload sent by odr-dabmux, IP / TCP / UDP headers not included (+3-5 %). TCP: measured on each connection; UDP and off air: estimated from the bit rates."><span>Network output</span> <b></b></span><button type="button" class="btn btn-mini svc-toggle nx-autostart"></button></div><div class="nx-tx-list"></div>');
  // rings: what fills up (capacity, CPU, memory, disk); the cards keep the plain counts
  const RINGS = [['cap', 'Capacity'], ['cpu', 'CPU'], ['ram', 'Memory'], ['disk', 'Disk']];
  const rings = el('section', 'nx-rings', RINGS.map(([k, label]) => `<div class="nx-ring" data-ring="${k}"><div class="nx-ring-g"><svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="43"/><circle class="v" cx="50" cy="50" r="43" pathLength="100" stroke-dasharray="0 100"/></svg><b></b></div><div class="nx-ring-t"><div class="stat-title">${label}</div><div class="nx-ring-v"></div><div class="nx-ring-s"></div></div></div>`).join(''));
  const capChip = el('button', 'nx-cap');   // capacity, beside the title of the services
  capChip.type = 'button';
  capChip.title = 'Open Supervision';
  capChip.addEventListener('click', () => btnOverview.click());
  const sysBar = el('div', 'nx-sys');   // header, beside the logo: CPU, memory, disk, capacity
  sysBar.setAttribute('role', 'status');
  sysBar.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) { if (b.dataset.svc) showService(b.dataset.svc); else btnOverview.click(); }
  });
  const scrim = el('div', 'nx-scrim');
  const strip = el('button', 'nx-strip');   // first alarm, above the services
  strip.type = 'button';
  strip.hidden = true;
  const btnDiag = el('button', 'tool nx-diag', `${icon('<path d="M3 12h4l2-6 4 12 2-6h6"/>')}<span class="nx-label">Diagnostics</span>`);
  btnDiag.type = 'button';
  btnDiag.addEventListener('click', () => byId('btnAdvDiag').click());
  const btnFind = el('button', 'btn nx-find', icon('<circle cx="11" cy="11" r="6"/><path d="M20 20l-4.5-4.5"/>'));
  btnFind.title = 'Search, sort and view';
  const btnTools = el('button', 'btn nx-tools', icon('<path d="M5 12h.01M12 12h.01M19 12h.01"/>'));
  btnTools.title = 'Import / Export, bulk edit';
  for (const b of [btnFind, btnTools]) { b.type = 'button'; b.setAttribute('aria-label', b.title); b.setAttribute('aria-expanded', 'false'); }

  const colsToggle = el('button', 'btn btn-mini nx-cols', '');
  colsToggle.type = 'button';

  // services over the whole width: menu and right column hidden (the header keeps Stop, ON AIR and the alarm count)
  const wideToggle = el('button', 'btn btn-mini nx-wide-btn', '');
  wideToggle.type = 'button';

  const header = document.querySelector('header.top');
  const main = document.querySelector('main.main');
  const air = header.querySelector('.air');
  // the player goes to the header (it plays on whatever page is shown), when there is room
  const mini = byId('miniPlayer'), miniHome = document.createComment('');
  mini.before(miniHome);
  const roomy = window.matchMedia('(min-width: 1181px)');
  // labels in a <span>: hidden when the menu shows icons only
  [...NAV_ORDER].forEach((id) => {
    const b = byId(id);
    b?.childNodes.forEach((n) => {
      if (n.nodeType !== 3 || !n.nodeValue.trim()) return;
      const s = el('span', 'nx-label');
      n.replaceWith(s);
      s.appendChild(n);
      if (!b.title) b.title = n.nodeValue.trim();
    });
  });
  for (const id of FOOT_ORDER) byId(id)?.append(el('span', 'nx-foot-label', id === 'btnSignOut' ? 'Sign out' : 'About DABcast'));   // phones: beside the icon
  tab('', btnServices.querySelector('svg').outerHTML, 'Services');
  tab('multiplex', btnMultiplex.querySelector('svg').outerHTML, 'Multiplex');
  tab('player', spriteIcon('i-player'), 'Player');
  tab('alarms', icon('<path d="M12 4 2.8 19.5h18.4zM12 10v4.5M12 17h.01"/>'), 'Alarms').append(el('span', 'nx-alarm-pill nx-tab-pill'));
  const tabMore = tab('more', icon('<path d="M5 12h.01M12 12h.01M19 12h.01"/>'), 'More');
  tabMore.setAttribute('aria-expanded', 'false');

  // ── Pages: the windows of the menu shown in the page instead of over it ──
  // Their own code still opens and closes them (timers, loading, checks): only showModal() is redirected here.
  const proto = HTMLDialogElement.prototype;
  const PAGES = {   // address (#…) → window, button that opens it, entry of the menu
    supervision: { dlg: overviewDlg, open: () => overviewDlg.showModal(), menu: btnOverview },
    multiplex: { dlg: byId('dlgMux'), open: () => openMuxDialog(), menu: btnMultiplex },
    player: { dlg: byId('dlgPlayer'), btn: 'btnPlayer' },
    levels: { dlg: byId('dlgLevels'), btn: 'btnLevels' },
    slides: { dlg: byId('dlgSlides'), btn: 'btnSlides' },
    spi: { dlg: byId('dlgSpi'), btn: 'btnSpi' },
    log: { dlg: byId('dlgLogs'), btn: 'btnLogs' },
    alerts: { dlg: byId('dlgTelegram'), btn: 'btnTelegram' },
    system: { dlg: byId('dlgAbout'), btn: 'btnAbout' },
    diagnostics: { dlg: byId('dlgDiag'), btn: 'btnAdvDiag', menu: byId('btnAbout') },
    settings: { dlg: byId('dlgAuth'), btn: 'btnAuthTile' },
    alarms: { dlg: alarmsDlg, open: () => alarmsDlg.showModal() },   // phones only: the right column of a computer
  };
  const known = (key) => Boolean(PAGES[key]) && (key !== 'alarms' || phone.matches);
  const pagesBox = el('div', 'nx-pages');
  let page = '';   // '' = Services
  let dirty = false, muxSnap = '';
  const setDirty = (on) => { dirty = on; document.body.classList.toggle('nx-dirty', on); };
  let noAsk = false;   // opened by this script: the question about unsaved changes is already answered
  const openPageByKey = (key) => { if (STATE?.mustChangePassword) return; const p = PAGES[key]; noAsk = true; try { if (p.open) p.open(); else byId(p.btn).click(); } finally { noAsk = false; } };
  const muxChanged = () => page === 'multiplex' && muxSnap !== JSON.stringify(muxDlgFieldValues());
  const mayLeave = () => !(dirty || muxChanged()) || confirm('Changes on this page are not saved: they will be lost. Leave the page?');

  function showPage(key, fromHistory = false) {   // display only: the window is opened / closed by the callers
    page = key;
    document.body.classList.toggle('nx-on-page', !!key);
    if (key) document.body.dataset.nxPage = key; else delete document.body.dataset.nxPage;
    const current = key === 'diagnostics' && phone.matches ? btnDiag : key ? PAGES[key].menu || byId(PAGES[key].btn) : btnServices;
    setMore(false);
    nav.querySelectorAll('.tool').forEach((b) => {
      b.classList.toggle('nx-current', b === current);
      if (b === current) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    const onTab = tabs.querySelector(`[data-tab="${key}"]`) || tabMore;
    tabs.querySelectorAll('.nx-tab').forEach((b) => { b.classList.toggle('nx-current', b === onTab); if (b === onTab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
    if (key === 'alarms') loadEvents();
    if (!key) _meterTwAt = 0;   // meters: width read again at once (0 while the table was hidden)
    const hash = key ? `#${key}` : '';
    if (!fromHistory && location.hash !== hash) history.pushState(null, '', `${location.pathname}${location.search}${hash}`);
    window.scrollTo(0, 0);
  }
  const leaving = new Set();   // windows closed by a page change (their 'close' event comes later)
  function closeCurrent() {
    const d = page && PAGES[page].dlg;
    setDirty(false);
    if (!d?.open) return;
    leaving.add(d);
    if (page === 'player') d.close('minimize'); else d.close();   // the player keeps playing (header)
  }
  let goingBack = '';   // page asked by the browser's Back / Forward
  function enter(key, dlg, show) {
    if (page && page !== key) closeCurrent();
    setDirty(false);
    if (!dlg.open) show.call(dlg);
    if (key !== 'multiplex') { dlg.tabIndex = -1; dlg.focus({ preventScroll: true }); }   // not the first field: nothing is being typed yet
    showPage(key, goingBack === key);
    if (key === 'log') byId('logsPre').scrollTop = byId('logsPre').scrollHeight;   // latest lines (filled while it was hidden)
    goingBack = '';
    if (key === 'multiplex') muxSnap = JSON.stringify(muxDlgFieldValues());
  }
  function goServices(fromHistory = false) {
    if (!page) return;
    closeCurrent();
    showPage('', fromHistory);
  }
  for (const [key, p] of Object.entries(PAGES)) {
    const method = key === 'multiplex' ? 'show' : 'showModal';
    p.dlg[method] = function open() {
      // Settings stays a window while the default password must be changed
      if ((key === 'settings' && STATE?.mustChangePassword)) { proto[method].call(this); return; }
      enter(key, this, proto.show);
    };
    p.dlg.addEventListener('close', () => {
      if (leaving.delete(p.dlg) || page !== key) return;
      // closed by its own Save / Cancel: the page stays, with the values now saved
      setDirty(false);
      openPageByKey(key);
    });
  }
  // unsaved changes: fields typed by the user on the pages that have a Save button; any successful save clears it
  document.addEventListener('input', (e) => {
    if (e.target.matches(':autofill')) return;   // filled by the browser (saved password), not typed
    if (e.isTrusted && page && e.target.closest('#dlgMux, #dlgTelegram, #dlgAuth, #epgEdit')) setDirty(true);
  }, true);
  // same for the buttons and drag & drop that change a list (outputs, guide lines): only when the list did change
  const listState = () => `${JSON.stringify(NET_OUTPUTS)}|${byId('epgGrid')?.children.length}`;
  for (const type of ['click', 'drop']) document.addEventListener(type, (e) => {
    if (!e.isTrusted || !page || !e.target.closest?.('#netAdd, #netOutputs, #epgAddRow, #epgGrid')) return;
    const before = listState();
    setTimeout(() => { if (page && listState() !== before) setDirty(true); });
  }, true);
  byId('epgBack')?.addEventListener('click', () => setDirty(false));
  const appApi = window.api;
  window.api = async function api(path, opts) {
    const r = await appApi(path, opts);
    if (dirty && opts?.method && opts.method !== 'GET' && !/test|check|preview|detect|\/api\/mux\/|^\/api\/settings\{"autoStart":\w+\}$/.test(`${path}${opts.body || ''}`)) setDirty(false);
    return r;
  };
  // the menu: same page = nothing to do; unsaved changes = ask first
  const guard = (e) => {
    if (noAsk) return;
    const b = e.target.closest('.tool');
    const key = b && (b === btnServices ? '' : b === btnMultiplex ? 'multiplex' : b === btnOverview ? 'supervision' : b === btnDiag ? 'diagnostics' : Object.keys(PAGES).find((k) => PAGES[k].btn === b.id));
    if (key === undefined || key === null) return;   // Dablin…: not a page
    if ((key === page && b !== null) || !mayLeave()) { e.stopImmediatePropagation(); e.preventDefault(); }
  };
  nav.addEventListener('click', guard, true);
  btnServices.addEventListener('click', () => goServices());
  btnOverview.addEventListener('click', () => { if (!STATE?.mustChangePassword) overviewDlg.showModal(); });
  btnMultiplex.addEventListener('click', () => { if (!STATE?.mustChangePassword) openMuxDialog(); });
  // the Multiplex line unfolds the panel on Services in the other interface; on its page it is only the title
  const muxLine = (e) => { if (page === 'multiplex' && !e.target.closest('button') && (e.type === 'click' || e.key === 'Enter' || e.key === ' ')) e.stopImmediatePropagation(); };
  byId('muxSummary').addEventListener('click', muxLine, true);
  byId('muxSummary').addEventListener('keydown', muxLine, true);
  // address: #page, or #service=<id> for the details of a service on a phone (its Back button closes them)
  const hashService = () => (location.hash.startsWith('#service=') ? decodeURIComponent(location.hash.slice(9)) : '');
  const bareUrl = () => `${location.pathname}${location.search}`;
  let fromHistory = false;
  const selectQuietly = (id) => { fromHistory = true; selectedServiceId = id || null; try { window.render(); } finally { fromHistory = false; } };
  window.addEventListener('popstate', () => {
    setMore(false);
    const svcId = hashService(), key = location.hash.slice(1);
    if (page && key !== page && !mayLeave()) { history.pushState(null, '', `${bareUrl()}#${page}`); return; }
    if (known(key)) {
      if (key === page) return;
      setDirty(false);
      goingBack = key;   // some pages load before they open
      openPageByKey(key);
      return;
    }
    goServices(true);
    if (phone.matches && svcId !== (selectedServiceId || '')) selectQuietly(svcId);
  });

  // tabs and "More" sheet
  function setMore(open) {
    document.body.classList.toggle('nx-more', open);
    tabMore.setAttribute('aria-expanded', String(open));
  }
  tabs.addEventListener('click', (e) => {
    const b = e.target.closest('.nx-tab');
    if (!b) return;
    const key = b.dataset.tab;
    if (key === 'more') { setMore(!document.body.classList.contains('nx-more')); return; }
    setMore(false);
    if (key === page) { window.scrollTo(0, 0); return; }
    if (key === 'alarms') { if (mayLeave()) alarmsDlg.showModal(); return; }
    (key === '' ? btnServices : key === 'multiplex' ? btnMultiplex : byId(PAGES[key].btn)).click();   // the menu's own buttons (same question)
  });
  scrim.addEventListener('click', () => setMore(false));
  nav.addEventListener('click', (e) => { if (e.target.closest('button')) setMore(false); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('nx-more')) { e.stopImmediatePropagation(); setMore(false); tabMore.focus(); } }, true);
  strip.addEventListener('click', () => tabs.querySelector('[data-tab="alarms"]').click());
  // Services on a phone: search / sort / view and import / bulk edit unfold under the title
  const unfold = (b, cls) => { const open = document.body.classList.toggle(cls); b.setAttribute('aria-expanded', String(open)); return open; };
  btnFind.addEventListener('click', () => {
    if (unfold(btnFind, 'nx-find-open')) byId('svcSearch').focus();
    else if (VIEW.q) { VIEW.q = ''; byId('svcSearch').value = ''; window.render(); }   // folded = no hidden filter
  });
  btnTools.addEventListener('click', () => unfold(btnTools, 'nx-tools-open'));
  byId('svcTable').addEventListener('click', (e) => {   // its button is not in the card
    if (phone.matches && e.target.closest('tr.spi-row') && !e.target.closest('button')) byId('btnSpi').click();
  });
  VIEW.compact = false;   // one view only (an older 'Compact' choice is ignored)

  const back = el('button', 'nx-link nx-back', '‹ System information');
  back.type = 'button';
  back.addEventListener('click', () => byId('btnAbout').click());
  byId('dlgDiag').querySelector('.modal-head').before(back);

  // ── Layout: built once, then only what differs between a computer and a phone is moved ──
  document.body.classList.add('ui-new');
  nav.append(btnOverview, btnServices, btnMultiplex, ...NAV_ORDER.map(byId).filter(Boolean), btnDiag, navFoot);
  // discreet, computers only (phones: About window)
  const coffee = el('a', 'nx-coffee', `${icon('<path d="M4 9h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM17 10.5h1.5a2.75 2.75 0 0 1 0 5.5H17M8.5 3v2.5M12.5 3v2.5"/>')}<span class="nx-label">Buy me a coffee</span>`);
  coffee.href = 'https://buymeacoffee.com/dabodr';
  coffee.target = '_blank';
  coffee.rel = 'noopener';
  coffee.title = 'DABcast is free: support its development';
  navFoot.append(coffee, ...FOOT_ORDER.map(byId).filter(Boolean));
  center.append(byId('pwdBanner'), strip, pagesBox, main);
  overviewDlg.firstElementChild.append(rings, byId('statsRow'), byId('statDetail'), cuCard, txCard);
  for (const { dlg } of Object.values(PAGES)) if (dlg.id !== 'dlgMux') { dlg.classList.add('nx-page'); pagesBox.append(dlg); }
  shell.append(nav, center, side, detail);
  header.after(shell);
  document.body.append(scrim, tabs);
  air.before(sideToggle);
  header.querySelector('.brand').after(sysBar);
  byId('ioMenu').before(colsToggle);
  byId('btnAdd').after(wideToggle);
  byId('btnAdd').before(btnFind, btnTools);
  byId('btnAdd').closest('.card-head').querySelector('.card-title-row').append(capChip);
  function layout() {
    const small = phone.matches;
    document.body.classList.toggle('nx-phone', small);
    if (!small && page === 'alarms') goServices();
    setMore(false);
    _meterTwAt = 0;
    if (small) { alarmsDlg.firstElementChild.append(side); tabs.before(mini); }
    else {
      detail.before(side);
      if (roomy.matches) sideToggle.before(mini); else miniHome.after(mini);
    }
    update();
  }
  new ResizeObserver(() => document.documentElement.style.setProperty('--nx-top', `${header.offsetHeight}px`)).observe(header);

  // right column and columns of the table: choices kept in the browser
  const setSide = (open) => { document.body.classList.toggle('nx-side-off', !open); sideToggle.setAttribute('aria-pressed', String(open)); };
  const setCols = (all) => { document.body.classList.toggle('nx-all-cols', all); colsToggle.textContent = all ? 'Fewer columns' : 'All columns'; };
  let sideOpen = pref('dabcast.nxSide') !== '0', allCols = pref('dabcast.nxCols') === '1';
  let wide = pref('dabcast.nxWide') === '1';
  const setWide = (on) => {
    wide = on;
    document.body.classList.toggle('nx-wide', on);
    wideToggle.innerHTML = icon(on ? '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>' : '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>');
    wideToggle.title = on ? 'Show the menu and the alarms again (Esc)' : 'Full width: hide the menu and the alarms column';
    wideToggle.setAttribute('aria-label', wideToggle.title);
    wideToggle.setAttribute('aria-pressed', String(on));
    _meterTwAt = 0;
  };
  const chooseWide = (on) => { pref('dabcast.nxWide', on ? '1' : '0'); setWide(on); };
  setSide(sideOpen); setCols(allCols); setWide(wide);
  wideToggle.addEventListener('click', () => chooseWide(!wide));
  // Esc: closes the details first (app.js deselects the row), the full width at the next press
  let escFree = false;
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') escFree = !selectedServiceId && !document.querySelector('dialog[open]:not(#dlgMux)') && !e.target.closest?.('input, select, textarea'); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && escFree && wide && !page && !phone.matches) chooseWide(false); });
  sideToggle.addEventListener('click', () => { if (wide && !page) { chooseWide(false); sideOpen = false; } sideOpen = !sideOpen; pref('dabcast.nxSide', sideOpen ? '1' : '0'); setSide(sideOpen); if (sideOpen) loadEvents(); });
  colsToggle.addEventListener('click', () => { allCols = !allCols; pref('dabcast.nxCols', allCols ? '1' : '0'); setCols(allCols); });
  side.addEventListener('click', (e) => {
    if (e.target.closest('[data-nx="logs"]')) { byId('btnLogs').click(); return; }
    const a = e.target.closest('[data-svc]');
    if (a) showService(a.dataset.svc);
    else if (e.target.closest('[data-sys]')) btnOverview.click();
  });
  const rowOf = (id) => document.querySelector(`#svcTable tr[data-service-id="${CSS.escape(id)}"]`);
  function showService(id) {
    if (page) { if (!mayLeave()) return; goServices(phone.matches); }   // phone: Back returns to this page
    selectedServiceId = id;   // same selection as a click on the row
    window.render();
    rowOf(id)?.scrollIntoView({ block: 'nearest' });
  }

  // ── Details of the selected service ──
  let detailId = null;
  const selected = () => (selectedServiceId && STATE?.preset?.services.find((s) => s.id === selectedServiceId)) || null;
  function renderDetail() {
    const svc = selected();
    document.body.classList.toggle('nx-has-detail', !!svc);
    if (!svc) {
      const was = detailId;
      detailId = null;
      // closed with ‹ : the address goes back with it
      if (was && !fromHistory && !page && hashService()) { if (history.state?.nxSvc) history.back(); else history.replaceState(null, '', bareUrl()); }
      return;
    }
    const isNew = detailId !== svc.id;
    detailId = svc.id;
    if (isNew && phone.matches && !page) {
      if (!fromHistory && hashService() !== svc.id) history.pushState({ nxSvc: 1 }, '', `${bareUrl()}#service=${encodeURIComponent(svc.id)}`);
      detail.querySelector('.nx-d-close').focus({ preventScroll: true });
    }
    const q = (c) => detail.querySelector(c);
    const put = (n, t) => { if (n.textContent !== t) n.textContent = t; };
    put(q('.nx-d-name'), svc.identity?.ps8 || svc.id);
    put(q('.nx-d-long'), svc.identity?.ps16 || '');
    const thumb = rowOf(svc.id)?.querySelector('img.sls-thumb');
    const src = thumb && thumb.style.display !== 'none' ? thumb.getAttribute('src') : '';
    const img = q('.nx-d-slide');
    img.hidden = !src;
    if (src && img.getAttribute('src') !== src) img.src = src;
    const live = STATE.muxRunning && svc.enabled !== false, here = PL.playing && PL.svcId === svc.id;
    const enc = live && !isDirectId(svc.id);
    const toggle = rowOf(svc.id)?.querySelector('[data-act="toggle"]'), del = rowOf(svc.id)?.querySelector('[data-act="del"]');
    const b = (act, label, cls = '', attrs = '') => `<button type="button" class="btn btn-sm ${cls}" data-d="${act}"${attrs}>${label}</button>`;
    const noMove = byId('svcMove').classList.contains('hidden') ? ' disabled title="Sorted or filtered list: back to the multiplex order first"' : '';
    const toggleHtml = toggle ? `<button type="button" class="btn btn-sm ${esc(toggle.className.replace(/\bbtn(-\w+)?\b/g, '').trim())}" data-d="toggle" title="${esc(toggle.title)}"${toggle.disabled ? ' disabled' : ''}>${esc(toggle.textContent)}</button>` : '';
    setHtml(detailBar, `${toggleHtml}${b('edit', 'Edit service', 'btn-primary')}`);
    setHtml(q('.nx-d-actions'), [
      live || here ? b('play', here ? '■ Stop' : '▶ Listen', 'nx-d-play') : '',
      b('edit', 'Edit'),
      toggleHtml,
      // phones: what the row and the drag & drop do on a computer
      phone.matches ? `${b('up', '<span aria-hidden="true">▲</span> <span>Move up</span>', '', noMove)}${b('down', '<span aria-hidden="true">▼</span> <span>Move down</span>', '', noMove)}${b('export', 'Export')}` : '',
      b('del', 'Delete', '', ` title="${esc(del?.title || '')}"${!del || del.disabled ? ' disabled' : ''}`),
      enc ? `<div class="nx-d-restart">${b('restart-main', 'Restart on main', 'btn-danger')}${svc.input?.backupUri ? b('restart-backup', 'Restart on backup', 'btn-danger') : ''}</div>` : '',
    ].join(''));
    setHtml(q('.nx-d-info'), svcInfoHtml(svc));
    if (isNew) { q('.nx-d-scroll').scrollTop = 0; renderDetailEvents(); if (!sideOpen || phone.matches) loadEvents(); }
  }
  detail.addEventListener('click', (e) => {
    const url = e.target.closest('.svcinfo-url');
    if (url) { url.classList.toggle('open'); return; }
    if (e.target.closest('[data-nx="close"]')) { closeDetail(); return; }
    if (e.target.closest('.nx-d-slide')) {   // larger, as from the table
      const thumb = rowOf(detailId)?.querySelector('img.sls-thumb');
      if (thumb) { selectedServiceId = null; thumb.click(); }   // the click also selects the row again (it would unselect it)
      return;
    }
    const act = e.target.closest('[data-d]')?.dataset.d, svc = selected();
    if (!act || !svc) return;
    if (act === 'play') { if (PL.playing && PL.svcId === svc.id) plStop(); else plPlay(svc.id); window.render(); return; }
    if (act === 'up' || act === 'down') { byId(act === 'up' ? 'btnMoveUp' : 'btnMoveDown').click(); return; }
    if (act === 'export') { byId('btnExportService').click(); return; }
    if (act.startsWith('restart-')) { restartOnStream(svc, act.slice(8)); return; }
    rowOf(svc.id)?.querySelector(`[data-act="${act}"]`)?.click();   // the row's own buttons: same questions and rules
  });
  const closeDetail = () => { selectedServiceId = null; window.render(); };
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && detailId && !document.querySelector('dialog[open]:not(#dlgMux)') && !e.target.closest?.('input, select, textarea')) closeDetail();
  });

  // table header kept in sight while scrolling, only when the table fits (else its box scrolls sideways)
  const wrap = main.querySelector('.tablewrap');
  const fit = () => wrap.classList.toggle('nx-fit', byId('svcTable').offsetWidth <= wrap.clientWidth + 1);
  const fitObs = new ResizeObserver(fit);
  fitObs.observe(wrap); fitObs.observe(byId('svcTable'));

  // ── Capacity map: one block per sub-channel, in the order of the multiplex ──
  // same figures and limits as the Capacity and System cards of app.js
  function setRing(key, pct, val, sub, lim) {
    const n = rings.querySelector(`[data-ring="${key}"]`), known = Number.isFinite(pct);
    const cls = !known ? '' : pct >= lim[1] ? 'bad' : pct >= lim[0] ? 'warn' : 'ok';
    if (n.dataset.level !== cls) n.dataset.level = cls;
    const dash = `${known ? Math.min(100, Math.max(0, pct)).toFixed(1) : 0} 100`, arc = n.querySelector('.v');
    if (arc.getAttribute('stroke-dasharray') !== dash) arc.setAttribute('stroke-dasharray', dash);
    setHtml(n.querySelector('b'), known ? `${Math.round(pct)}<small> %</small>` : '—');
    setHtml(n.querySelector('.nx-ring-v'), val);
    setHtml(n.querySelector('.nx-ring-s'), sub);
    return cls;
  }
  function renderRings() {
    const cap = STATE.preset.capacity || {}, max = cap.maxCu || 864, used = cap.totalCu || 0;
    const lv = {};   // level of each ring → system alarms
    setRing('cap', used / max * 100, `${used} / ${max} CU`, hasPendingMux() ? `<span class="stat-pending">→ ${plannedTotalCu()} after restart</span>` : cap.dataCu ? `audio ${used - cap.dataCu}, SPI ${cap.dataCu}` : '', [80, 100.01]);
    lv.cap = [used > max ? 'bad' : 'ok', `${used} / ${max} CU`, `${Math.round(used / max * 100)} %`];   // short text for the header
    const L = SYS_LOAD || {}, gb = (mb) => (mb / 1024).toFixed(1), d = L.disk;
    const pc = (v) => (Number.isFinite(v) ? `${Math.round(v)} %` : '—');
    lv.cpu = [setRing('cpu', L.cpuPct ?? NaN, L.cores ? `${L.cores} cores` : '—', '', [70, 90]), pc(L.cpuPct)];
    const ram = L.memTotalMb && L.memAvailableMb != null ? L.memTotalMb - L.memAvailableMb : NaN;
    lv.ram = [setRing('ram', ram / L.memTotalMb * 100, Number.isFinite(ram) ? `${gb(ram)} / ${gb(L.memTotalMb)} GB` : '—', '', [80, 92]), pc(ram / L.memTotalMb * 100)];
    // little room left counts as much as the percentage
    lv.disk = [setRing('disk', d ? d.usedPct : NaN, d ? `${d.freeGb} GB free` : '—', d ? `/ ${d.totalGb} GB` : '', [90, d && d.freeGb < 2 ? 0 : 95]), pc(d?.usedPct)];
    noteSys(lv);
    const card = byId('statsRow').querySelector('[data-stat="Ensemble"]');
    if (card) { setHtml(overviewDlg.querySelector('.nx-ens b'), esc(card.querySelector('.stat-val').textContent)); setHtml(overviewDlg.querySelector('.nx-ens span'), esc(`· ${card.querySelector('.stat-sub').textContent}`)); }
  }
  // Transmitters: outputs and connections already polled by app.js; the button is the one of the Multiplex page
  // network output (same figures as Sys. info): asked only while Supervision is shown
  const NET_MS = 10000;
  let net = null, netAt = 0, netBusy = false;
  async function loadNet() {
    if (netBusy || page !== 'supervision' || document.hidden || Date.now() - netAt < NET_MS) return;
    netBusy = true; netAt = Date.now();
    try { net = (await appApi('/api/system/info')).muxNet || null; renderTx(); } catch { net = null; } finally { netBusy = false; }
  }
  const rate = (v) => `${Math.round(v).toLocaleString(document.documentElement.lang || undefined)} kbit/s`;
  // → [kbit/s leaving now, estimate for one receiver]
  function netOf(o) {
    if (o.type === 'hackrf' || o.type === 'sdr') return [0, 0];   // local modulator: nothing on the network
    const n = net?.outputs?.find((x) => !x.monitor && (x.id === o.id || x.port === o.port));
    const srt = o.type === 'edi-srt', m = srt ? net?.outputs?.find((x) => x.id === o.id) : n;
    if (!m) return [0, 0];
    if (srt) return [o.srt?.connected ? m.estimateKbps : 0, m.estimateKbps];
    if (m.proto === 'udp') return [m.local ? 0 : m.estimateKbps, m.estimateKbps];
    return [m.clients.reduce((t, c) => t + (c.kbps ?? m.estimateKbps), 0), m.estimateKbps];
  }
  function renderTx() {
    const outs = MUX_OUT?.outputs || [], onAir = !!(net?.running && STATE.muxRunning);
    const srtKbps = outs.reduce((t, o) => t + (o.type === 'edi-srt' ? netOf(o)[0] : 0), 0);   // not counted by the server (local relay)
    setHtml(txCard.querySelector('.nx-net b'), onAir ? esc(rate(net.totalKbps + srtKbps)) : '—');
    const rateHtml = (o) => {
      const [now, each] = netOf(o);
      if (onAir && now) return `<em>${esc(rate(now))}</em>`;
      return each && o.enabled !== false ? `<em class="muted" title="Estimated rate for one receiver">≈ ${esc(rate(each))}</em>` : '<em></em>';
    };
    // a remote receiver on the ETI monitoring output is in the total: shown too
    const mon = onAir ? (net.outputs || []).filter((x) => x.monitor && x.clients.length) : [];
    const monitorHtml = mon.map((x) => `<button type="button" class="nx-tx-row"><i class="nx-dot ok"></i><b>ETI monitor</b><small translate="no">:${esc(x.port)}</small><span class="ok">${esc(`${x.clients.length} connected: ${x.clients.map((c) => c.peer).join(', ')}`)}</span><em>${esc(rate(x.clients.reduce((t, c) => t + (c.kbps ?? x.estimateKbps), 0)))}</em></button>`).join('');
    setHtml(txCard.querySelector('.nx-tx-list'), outs.map((o) => {
      const [cls, text] = muxOutState(o, MUX_OUT.running);
      const where = o.type === 'hackrf' || o.type === 'sdr' ? o.dabBlock : `:${o.port}`;
      return `<button type="button" class="nx-tx-row"><i class="nx-dot ${cls}"></i><b class="ps">${esc(o.name)}</b><small translate="no">${esc(NET_TYPE_LABEL[o.type] || o.type)} ${esc(where)}</small><span class="${cls}">${esc(text)}</span>${rateHtml(o)}</button>`;
    }).join('') + monitorHtml || '<button type="button" class="nx-tx-row"><span>no transmitter output — click to add one</span></button>');
    const from = byId('muxAutoStartBtn'), b = txCard.querySelector('.nx-autostart'), on = !!STATE.settings?.autoStart;
    b.classList.toggle('on', on); b.classList.toggle('off', !on);
    b.setAttribute('aria-pressed', String(on));
    b.title = from.title;
    setHtml(b, `Start mux at boot · ${on ? 'ON' : 'OFF'}`);
  }
  txCard.addEventListener('click', (e) => {
    if (e.target.closest('.nx-autostart')) { byId('muxAutoStartBtn').click(); setTimeout(renderTx, 500); }
    else if (e.target.closest('.nx-tx-row')) btnMultiplex.click();
  });
  // one colour per block, neighbours always different (white text readable on each: contrast >= 4.5)
  const CU_COLORS = ['#2f6fb3', '#a8542a', '#2b7d5b', '#8a4a9e', '#8a6a12', '#1f7a8c', '#b0476a', '#5a7a26', '#5d5cc0', '#9a5b3c', '#2a7a78', '#7d5570'];
  function renderCu() {
    const cap = STATE.preset.capacity || {};
    const max = cap.maxCu || 864;
    const list = (STATE.preset.services || []).filter((s) => s.enabled !== false)
      .sort((a, b) => (a.ui?.order ?? 0) - (b.ui?.order ?? 0));
    const blocks = list.map((s, i) => `<button type="button" class="nx-cu-b" data-svc="${esc(s.id)}" style="flex-grow:${s.cu || 0};background:${CU_COLORS[i % CU_COLORS.length]}" `
      + `title="${esc(`${s.identity?.ps8 || s.id} · ${s.dab?.bitrateKbps ?? '?'} kbps · ${s.dab?.protectionLevel ?? ''} · ${s.cu ?? '?'} CU`)}"><span class="ps">${esc((s.identity?.ps8 || s.id).trim())}</span></button>`);
    if (cap.dataCu) blocks.push(`<button type="button" class="nx-cu-b nx-cu-spi" data-act="spi" style="flex-grow:${cap.dataCu}" title="SPI · ${cap.dataCu} CU"><span>SPI</span></button>`);
    const free = max - (cap.totalCu || 0), inBar = free >= max / 4;   // written in the free part when it is wide enough
    if (free > 0) blocks.push(`<span class="nx-cu-none" style="flex-grow:${free}">${inBar ? `<span>${free} CU free</span>` : ''}</span>`);
    setHtml(cuCard.querySelector('.nx-cu-bar'), blocks.join(''));
    setHtml(cuCard.querySelector('.nx-cu-free'), free < 0 ? `${-free} CU too many` : `${cap.totalCu || 0} / ${max} CU${inBar ? '' : ` · ${free} CU free`}`);
    cuCard.classList.toggle('nx-cu-over', free < 0);
    setHtml(capChip, `${cap.totalCu || 0} / ${max} CU`);
    capChip.classList.toggle('over', free < 0);
  }
  cuCard.addEventListener('click', (e) => {
    const b = e.target.closest('.nx-cu-b');
    if (!b) return;
    if (b.dataset.act === 'spi') byId('btnSpi').click(); else showService(b.dataset.svc);
  });

  // ── Active alarms: read from the state already polled by app.js ──
  // System: same limits as the rings of Supervision. CPU and memory count only after SYS_HOLD_MS above the
  // limit (short peaks are normal), and leave after as long below it.
  const SYS_HOLD_MS = 15000;
  const SYS = { cpu: ['CPU', 'High load', SYS_HOLD_MS], ram: ['Memory', 'Almost all used', SYS_HOLD_MS], disk: ['Disk', 'Almost full', 0], cap: ['Capacity', 'Exceeded', 0] };
  const sysSt = {};   // key → { cls shown, value, since: when the level left what is shown }
  function noteSys(lv) {
    for (const [k, [level, value, short]] of Object.entries(lv)) {
      const st = sysSt[k] ||= { cls: '', since: 0 };
      const cls = level === 'bad' ? 'err' : level === 'warn' ? 'warn' : '';
      st.now = cls || (level ? 'ok' : '');   // dot of the header: the level right now, without the delay
      st.value = value; st.short = short || value;
      if (Boolean(cls) === Boolean(st.cls)) { st.cls = cls; st.since = 0; continue; }
      st.since ||= Date.now();
      if (Date.now() - st.since >= SYS[k][2]) { st.cls = cls; st.since = 0; }
    }
  }
  const sysAlarms = () => Object.keys(SYS).filter((k) => sysSt[k]?.cls).map((k) => ({ sys: k, name: SYS[k][0], cls: sysSt[k].cls, text: SYS[k][1], more: sysSt[k].value }));
  const nameHtml = (a) => (a.sys ? `<b>${a.name}</b>` : `<b class="ps">${esc(a.name)}</b>`);
  const bySeverity = (l) => l.sort((a, b) => (a.cls === 'err' ? 0 : 1) - (b.cls === 'err' ? 0 : 1));
  function alarms() {
    const out = sysAlarms();
    if (!STATE.muxRunning) return bySeverity(out);
    if (STATE.muxFrozen) out.unshift({ sys: 'mux', name: 'Multiplex', cls: 'err', text: 'Frozen: nothing goes on air — Stop, then Start' });
    for (const s of STATE.preset.services || []) {
      if (s.enabled === false) continue;
      const rt = s.runtime || {}, st = String(rt.status || '').toUpperCase();
      const name = (s.identity?.ps8 || s.id).trim();
      const inp = MUX_STATS?.inputs?.[s.id];
      const backup = s.input?.backupUri && rt.activeUri === s.input.backupUri && rt.activeUri !== s.input.uri;
      if (st === 'ERROR' || st === 'RESTARTING') out.push({ id: s.id, name, cls: 'err', text: 'Encoder stopped', more: rt.encLastError });
      else if (inp && !inp.starting && inp.state === 'NoData') out.push({ id: s.id, name, cls: 'err', text: 'No data in the multiplex' });
      else if (inp && !inp.starting && inp.state === 'Silence' && !inp.noLevels) out.push({ id: s.id, name, cls: 'warn', text: 'Silence' });
      if (backup) out.push({ id: s.id, name, cls: 'warn', text: st === 'WARNING' ? 'On backup, unstable' : 'On backup' });
      else if (st === 'WARNING') out.push({ id: s.id, name, cls: 'warn', text: 'Unstable' });
    }
    return bySeverity(out);
  }
  window.nxAlarms = alarms;   // Alarms card of app.js
  function renderAlarms() {
    const list = alarms(), worst = list[0]?.cls || '';
    setHtml(side.querySelector('.nx-alarms'), list.length
      ? list.map((a) => `<button type="button" class="nx-alarm ${a.cls}" ${a.sys ? 'data-sys' : `data-svc="${esc(a.id)}"`}><i class="nx-dot ${a.cls}"></i><span>${nameHtml(a)}<span class="nx-what">${a.text}</span>${a.more ? `<small translate="no">${esc(a.more)}</small>` : ''}</span></button>`).join('')
      : `<p class="nx-none"><i class="nx-dot ${STATE.muxRunning ? 'ok' : ''}"></i><span>${STATE.muxRunning ? 'No alarm' : 'Off air'}</span></p>`);
    // header: the four levels, framed in colour once they are an alarm (small screens: the worst alarm only, + how
    // many more); the first station alarm, only while the right column is hidden and no system alarm (ui-new.css)
    const sys = list.filter((a) => a.sys), st = sys.length ? null : list[0];
    setHtml(sysBar, Object.keys(SYS).filter((k) => sysSt[k]).map((k) => `<button type="button" class="${sysSt[k].cls || 'ok'}${sys[0]?.sys === k ? ' worst' : ''}" title="Open Supervision"><i class="nx-dot ${sysSt[k].now}"></i><span>${SYS[k][0]}</span> <b translate="no">${esc(sysSt[k].short)}</b></button>`).join('')
      + (sys.length > 1 ? `<em translate="no">+${sys.length - 1}</em>` : '')
      + (st ? `<button type="button" class="nx-sys-st ${st.cls}" data-svc="${esc(st.id)}"><i class="nx-dot ${st.cls}"></i>${nameHtml(st)} <span>${st.text}</span></button>` : ''));
    strip.hidden = !list.length;
    if (list.length) {
      strip.classList.toggle('err', worst === 'err');
      setHtml(strip, `<i class="nx-dot ${worst}"></i><span>${nameHtml(list[0])} <span class="nx-what">${list[0].text}</span></span>${list.length > 1 ? `<em>+${list.length - 1}</em>` : ''}`);
    }
    for (const n of [side.querySelector('.nx-count'), sideToggle.querySelector('.nx-alarm-pill'), tabs.querySelector('.nx-tab-pill')]) {
      n.hidden = !list.length;
      n.classList.toggle('err', worst === 'err');
      if (n.textContent !== String(list.length)) n.textContent = String(list.length);
    }
  }

  // ── Recent events: events.log (WARN / ERROR, starts, stops, switches), only what was added since the last read ──
  const EVENTS_MS = 10000, EVENTS_TAIL = 64 * 1024, EVENTS_MAX = 40, GROUP_MS = 10 * 60000;
  let evText = '', evSize = -1, evCleared = '', evBusy = false;
  // plain words for the usual lines (translated like the rest of the page); any other line as it is in the log
  const PHRASES = [
    [/^encoder died/, 'err', 'Encoder stopped'],
    [/switching main => backup/, 'warn', 'Switched to the backup stream'],
    [/switching backup => main|switching back to main|trying main again/, 'ok', 'Back to the main stream'],
    [/^manual restart/, 'info', 'Restarted by hand'],
    [/gets no data/, 'err', 'No data in the multiplex: encoder restarted'],
    [/input underruns:/, 'warn', 'Short audio gaps (buffer underruns)'],
    [/^stream reconnected after/, 'info', 'Stream reconnected'],
    [/anti-dropout buffer/, 'warn', 'Stream down, anti-dropout buffer empty'],
    [/empty response from URL|json parse failed/, 'warn', 'Metadata: no answer from the address'],
    [/logo download failed/, 'warn', 'Logo: download failed'],
    [/cover \(web\) download failed/, 'warn', 'Cover (web): download failed'],
    [/cover \(push\) download failed/, 'warn', 'Cover (push): download failed'],
    [/cover (\(JSON\) )?download failed/, 'warn', 'Cover (JSON): download failed'],
    [/^odr-dabmux is frozen/, 'err', 'Multiplexer frozen: every service off air'],
    [/^odr-dabmux sends frames again/, 'ok', 'Multiplexer working again'],
    [/START SEQUENCE/, 'ok', 'Multiplex started'],
    [/STOP SEQUENCE/, 'info', 'Multiplex stopped'],
    [/^WebUI on /, 'info', 'DABcast started'],
    [/^player: .*FAILED/, 'warn', 'Web player: listening stopped'],
    [/^New version available/, 'info', 'New version available'],
  ];
  const LINE = /^\[([^\]]+)\] \[(\w+)\] \[([^\]]+)\] (.*)$/;
  function events(only = '') {
    const names = new Map((STATE?.preset?.services || []).map((s) => [s.id, (s.identity?.ps8 || s.id).trim()]));
    const groups = [], open = new Map();
    const lines = evText.split('\n');
    for (let i = lines.length - 1; i >= 0 && groups.length <= EVENTS_MAX; i--) {
      const m = LINE.exec(lines[i]);
      if (!m) continue;
      const [, iso, level, scope, raw] = m, t = Date.parse(iso);
      if (raw.startsWith('event journal started')) continue;   // marker for the report only
      if (scope.endsWith(':audioenc') && /^exit: code=/.test(raw)) continue;   // the watchdog says it: 'Encoder stopped'
      if (scope === 'sls' && /download (failed|error) /.test(raw)) continue;   // before 2.1.2: address only, the station's own line follows
      const id = scope.startsWith('svc:') ? scope.split(':')[1] : '';
      if (only && id !== only) continue;
      const p = PHRASES.find(([re]) => re.test(raw));
      const cls = p ? p[1] : level === 'ERROR' ? 'err' : level === 'WARN' ? 'warn' : 'info';
      const text = p ? p[2] : raw, key = `${id || scope}|${text}`;
      const g = open.get(key);
      if (g && g.first - t < GROUP_MS) { g.n++; g.first = t; continue; }   // the same thing again and again = one line
      const ev = { t, first: t, n: 1, id, name: id ? names.get(id) || id : '', text, plain: !p, cls, raw };
      open.set(key, ev);
      groups.push(ev);
    }
    // the same thing on several services at once (network cut…) = one line with their names
    const out = [];
    for (const g of groups.slice(0, EVENTS_MAX)) {
      const near = g.id && out.find((o) => o.id && o.text === g.text && o.t - g.t < 2 * 60000);
      if (!near) { out.push({ ...g, names: [g.name] }); continue; }
      if (!near.names.includes(g.name)) near.names.push(g.name);
      near.n = Math.max(near.n, g.n);
    }
    return out;
  }
  const trLog = (s) => window.DABCAST_I18N?.log?.(s) ?? s;   // log line in the language of the interface
  function eventsHtml(only) {
    const today = new Date().toDateString(), lang = document.documentElement.lang || undefined;
    let day = today;
    return events(only).map((e) => {
      const d = new Date(e.t);
      let head = '';
      if (d.toDateString() !== day) { day = d.toDateString(); head = `<div class="nx-day" translate="no">${esc(d.toLocaleDateString(lang, { weekday: 'long', day: 'numeric', month: 'long' }))}</div>`; }
      const why = e.plain ? null : / download failed: (.+?)(?: \([^()]*\))?$/.exec(e.raw);   // reason (HTTP 404…), site in the tooltip
      const body = `<span class="nx-what"${e.plain ? ' translate="no"' : ''}${why || e.plain ? ` title="${esc(e.raw)}"` : ''}>${esc(e.plain ? trLog(e.text) : e.text)}</span>${why ? `<span translate="no"> · ${esc(trLog(why[1]))}</span>` : ''}`;
      return `${head}<div class="nx-ev"${!only && e.id && e.names.length === 1 ? ` data-svc="${esc(e.id)}"` : ''}><time>${d.toTimeString().slice(0, 5)}</time><i class="nx-dot ${e.cls}"></i><span>${e.name && !only ? `<b class="ps">${esc(e.names.slice(0, 3).join(', '))}${e.names.length > 3 ? ` +${e.names.length - 3}` : ''}</b> ` : ''}${body}${e.n > 1 ? ` <em>×${e.n}</em>` : ''}</span></div>`;
    }).join('') || '<p class="nx-none"><span>No event recorded</span></p>';
  }
  const renderDetailEvents = () => { if (detailId) setHtml(detail.querySelector('.nx-events'), eventsHtml(detailId)); };
  const renderEvents = () => { setHtml(side.querySelector('.nx-events'), eventsHtml('')); renderDetailEvents(); };
  async function loadEvents() {
    if (evBusy || document.hidden || !(phone.matches ? page === 'alarms' || detailId : sideOpen || detailId) || !STATE || STATE.mustChangePassword) return;
    evBusy = true;
    try {
      const r = await fetch(`/api/logs?source=events&tail=${EVENTS_TAIL}${evSize >= 0 ? `&since=${evSize}&cleared=${encodeURIComponent(evCleared)}` : ''}`, { cache: 'no-store' });
      if (!r.ok) return;
      const text = await r.text();
      const add = r.headers.get('X-Log-Mode') === 'append';
      evSize = Number(r.headers.get('X-Log-Size')) || 0;
      evCleared = r.headers.get('X-Log-Cleared') || '';
      if (add && !text) return;
      evText = add ? (evText + text).slice(-2 * EVENTS_TAIL) : text;
      renderEvents();
    } catch { /* server away: next time */ } finally { evBusy = false; }
  }
  setInterval(loadEvents, EVENTS_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadEvents(); });

  // ── After each render of app.js ──
  let firstState = true;
  function update() {
    if (!STATE?.preset) return;
    document.body.classList.toggle('nx-running', STATE.muxRunning);
    renderCu();
    renderTx();
    loadNet();
    renderRings();
    renderAlarms();
    renderDetail();
    if (firstState) {
      firstState = false;
      loadEvents();
      const key = location.hash.slice(1);   // page reloaded, or opened from a bookmark
      if (known(key) && !STATE.mustChangePassword) openPageByKey(key);
      else if (phone.matches && hashService()) selectQuietly(hashService());
    }
  }
  const appRender = window.render;
  window.render = function render() { appRender(); update(); };

  phone.addEventListener('change', layout);
  roomy.addEventListener('change', layout);
  layout();
})();
