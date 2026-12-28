/*
  Phone app layer for index.html: bottom tabs, and picking up new data and design changes
  when the app is reopened. The sections themselves are the dashboard's own.
*/
(function () {
  'use strict';
  const root = document.documentElement;
  const app = document.getElementById('app');
  const bar = document.getElementById('tabbar');
  const badge = document.getElementById('tab-new');
  const kpis = document.getElementById('kpis');
  const phone = matchMedia('(max-width: 760px), (max-height: 500px) and (pointer: coarse)');
  const TABS = ['calendar', 'requests', 'availability', 'clients'];
  const STORE = 'ksp-app-tab';
  const scrolls = {};

  function show(tab, keepScroll) {
    if (!TABS.includes(tab)) tab = 'calendar';
    const from = app.dataset.tab;
    if (from) scrolls[from] = scrollY;
    app.dataset.tab = tab;
    bar.querySelectorAll('button').forEach((b) => {
      if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    try { sessionStorage.setItem(STORE, tab); } catch (e) { /* private mode */ }
    if (phone.matches && !keepScroll) scrollTo(0, from === tab ? 0 : scrolls[tab] || 0);
  }

  bar.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b) show(b.dataset.tab);
  });

  const layout = () => root.classList.toggle('is-app', phone.matches);
  phone.addEventListener('change', layout);
  layout();
  let first = '';
  try { first = sessionStorage.getItem(STORE) || ''; } catch (e) { /* private mode */ }
  show(first, true);

  // The dashboard calls this before it jumps to another section.
  window.kspApp = { show: (tab) => { if (phone.matches) show(tab, true); } };

  // New-request count on the Requests tab, read from the first summary tile.
  function count() {
    const n = parseInt(kpis.querySelector('.kpi-value')?.textContent, 10) || 0;
    badge.textContent = n ? (n > 99 ? '99+' : n) : '';
    badge.setAttribute('aria-label', n + ' new');
  }
  new MutationObserver(count).observe(kpis, { childList: true });
  count();

  // Reopening the app: refresh the data after 2 minutes away. After 30, reload the page,
  // which also picks up any design change. Never while someone is partway through typing.
  const inUse = () => !!document.querySelector('dialog[open], .is-loading') ||
    /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '') ||
    [...document.querySelectorAll('#app textarea')].some((t) => t.value.trim()) ||
    [...document.querySelectorAll('.book-form, .gift-form')].some((f) => f.offsetParent);
  let left = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { left = Date.now(); return; }
    const away = left ? Date.now() - left : 0;
    if (!phone.matches || app.hidden || !navigator.onLine || inUse()) return;
    if (away > 30 * 60000) location.reload();
    else if (away > 2 * 60000) document.getElementById('refresh-btn').click();
  });
})();
