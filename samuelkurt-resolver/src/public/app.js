'use strict';
/* Home Resolver panel: helpers, navigation. Plain JavaScript, no build step. The pages are in pages-*.js. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));
const pct = (x) => (x == null || !Number.isFinite(x) ? '–' : `${x > 0 && x < 0.1 ? (x * 100).toFixed(1) : Math.round(x * 100)} %`);
const msText = (x) => (x == null ? '–' : x < 10 ? `${x.toFixed(1)} ms` : x < 10000 ? `${Math.round(x)} ms` : `${Math.round(x / 1000)} s`);
const bytes = (n) => (n == null ? '–' : n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${Math.round(n / 1e6)} MB` : `${Math.round(n / 1e3)} KB`);
const plural = (n, one, many = `${one}s`) => `${fmt(n)} ${n === 1 ? one : many}`;
const time = (d) => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const day = (d) => new Date(d).toLocaleDateString([], { day: 'numeric', month: 'short' });

function ago(t) {
  if (!t) return 'never';
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return plural(Math.round(s / 86400), 'day') + ' ago';
}
function duration(s) {
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${plural(Math.floor(s / 86400), 'day')} ${Math.floor((s % 86400) / 3600)} h`;
}

async function api(method, path, body) {
  const file = body instanceof Blob;
  const res = await fetch(`/api/${path}`, { method, headers: { 'content-type': file ? 'application/octet-stream' : 'application/json', 'x-resolver': '1' }, body: body === undefined ? undefined : file ? body : JSON.stringify(body) });
  let data = {};
  try { data = await res.json(); } catch { /* no content */ }
  if (!res.ok) { const e = new Error(data.error || (res.status === 502 ? 'The panel is restarting. Try again in a moment.' : `Error ${res.status}`)); e.code = data.code; throw e; }
  return data;
}

function toast(text, err = false) {
  const t = document.createElement('div');
  t.className = `toast${err ? ' err' : ''}`;
  t.textContent = text;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), err ? 10000 : 4000);
}
// Runs an action from a button: button off meanwhile, errors as a message
async function act(btn, fn, busy) {
  const old = btn.textContent;
  btn.disabled = true;
  if (busy) btn.textContent = busy;
  try { return await fn(); } catch (e) { toast(e.message, true); return null; } finally { btn.disabled = false; if (busy) btn.textContent = old; }
}

// The settings, fresh for every page; changes go through save()
let S = null; let CAT = null; let META = null;
async function loadSettings() { META = await api('GET', 'settings'); S = META.settings; CAT = META.catalog; return S; }
async function save(method, path, body, done = 'Saved.') {
  const r = await api(method, path, body);
  if (r.settings) S = r.settings;
  toast(r.warning || done, !!r.warning);
  return r;
}

const switchHtml = (id, on, label = '') => `<label class="switch"><input type="checkbox" id="${id}" ${on ? 'checked' : ''} aria-label="${esc(label)}"><i></i></label>`;
const options = (list, cur) => list.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(l)}</option>`).join('');
const opt = (title, help, control) => `<div class="opt"><div class="txt"><b>${title}</b><small>${help}</small></div><div class="ctl">${control}</div></div>`;
const head = (title, sub, right = '') => `<div class="head"><div><h1>${title}</h1><p class="sub">${sub}</p></div>${right}</div>`;
const saveBar = (text) => `<div class="savebar"><span class="muted small">${text}</span><button class="primary" id="save">Save</button></div>`;

// Which groups something belongs to: small buttons to switch on and off
function groupChips(attr, groups) {
  if (S.groups.length === 1) return '';
  return `<span class="chips" ${attr}>${S.groups.map((g) => `<button type="button" class="gchip${groups.includes(g.id) ? ' on' : ''}" data-g="${g.id}" aria-pressed="${groups.includes(g.id)}">${esc(g.name)}</button>`).join('')}</span>`;
}
// fn(groups) after a click; { apply: false } only changes the buttons
function wireChips(root, fn) {
  $$('.gchip', root).forEach((b) => { b.onclick = () => { b.classList.toggle('on'); b.setAttribute('aria-pressed', b.classList.contains('on')); if (fn) fn(chosen(root)); }; });
}
const chosen = (root) => (S.groups.length === 1 ? [0] : $$('.gchip.on', root).map((b) => Number(b.dataset.g)));
const groupNames = (ids) => ids.map((i) => (S.groups.find((g) => g.id === i) || {}).name).filter(Boolean).join(', ') || 'no group';

function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  return new Promise((resolve, reject) => { // plain http (umbrel.local)
    const t = document.createElement('textarea');
    t.value = text; t.setAttribute('readonly', ''); t.className = 'offscreen';
    document.body.appendChild(t); t.select();
    const ok = document.execCommand('copy');
    t.remove();
    if (ok) resolve(); else reject(new Error('copy failed'));
  });
}
function wireCopy(root = document) {
  $$('[data-copy]', root).forEach((b) => { b.onclick = () => copyText(b.dataset.copy).then(() => toast('Copied.'), () => toast('Copying is not possible here; select the text instead.', true)); });
}

/* ---------------------------------------------------------------- navigation */

const ICON = {
  home: '<path d="M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z"/>', log: '<path d="M4 6h16M4 12h16M4 18h10"/>', connect: '<path d="M5 12.5a10 10 0 0 1 14 0M8 15.8a6 6 0 0 1 8 0M12 19.5h.01M2 9a14 14 0 0 1 20 0"/>',
  lists: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>', rules: '<path d="M4 7h10M4 12h7M4 17h10M17 9l3 3-3 3"/>', groups: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 5a3.5 3.5 0 0 1 0 6.6M18 14.5a6.5 6.5 0 0 1 3.5 5.5"/>',
  upstream: '<path d="M12 21V4M5 11l7-7 7 7"/>', names: '<path d="M3 11.5 12 4l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>', dhcp: '<rect x="3" y="14" width="18" height="6" rx="1.5"/><path d="M7 17h.01M11 17h.01M12 14V9M8 5.5a6 6 0 0 1 8 0"/>',
  tools: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>', check: '<path d="M3 12h4l3-8 4 16 3-8h4"/>', settings: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/>',
};
// [id, label] or a section title
const PAGES = [['home', 'Dashboard'], ['log', 'Query log'], ['connect', 'Connect devices'], 'Blocking', ['lists', 'Lists'], ['rules', 'Domains'], ['groups', 'Groups and devices'], 'DNS', ['upstream', 'Resolver'], ['names', 'Local names'], ['dhcp', 'DHCP'], 'System', ['tools', 'Tools'], ['check', 'Check-up'], ['settings', 'Settings']];
const MOVED = { overview: 'home', activity: 'log', blocking: 'lists', test: 'tools' }; // addresses of older versions
const VIEWS = {};
let refresher = null;
let current = null;

function every(s, fn) { clearInterval(refresher); refresher = setInterval(() => { if (!document.hidden) fn(); }, s * 1000); }
function route() {
  clearInterval(refresher);
  const [raw, query = ''] = location.hash.slice(1).split('?');
  const id = VIEWS[MOVED[raw] || raw] ? MOVED[raw] || raw : 'home';
  const token = {}; current = token;
  window.scrollTo(0, 0);
  $('#nav').innerHTML = PAGES.map((p) => (typeof p === 'string' ? `<div class="sec">${p}</div>` : `<a href="#${p[0]}" class="${p[0] === id ? 'on' : ''}"${p[0] === id ? ' aria-current="page"' : ''}><svg viewBox="0 0 24 24" aria-hidden="true">${ICON[p[0]]}</svg>${p[1]}${p[0] === 'check' ? '<span id="navcount"></span>' : ''}</a>`)).join('');
  const on = $('#nav a.on'); if (on) $('#nav').scrollLeft = on.offsetLeft - $('#nav').clientWidth / 2 + on.offsetWidth / 2; // phones: the menu is a strip
  badge();
  loadSettings().then(() => (current === token ? VIEWS[id](Object.fromEntries(new URLSearchParams(query))) : null)).catch((e) => { if (current === token) $('#main').innerHTML = `<div class="notice err">${esc(e.message)}</div>`; });
}

let state = null;
async function loadState() {
  state = await api('GET', 'state');
  badge();
  const a = mainAddress(state);
  $('#sideip').innerHTML = a ? `DNS server <code>${esc(a.address)}</code>` : '';
  return state;
}
const mainAddress = (s) => s.using.find((a) => a.kind === 'lan') || s.using[0] || null;
function badge() { const n = state ? state.notices.length + state.listErrors.length : 0; const el = $('#navcount'); if (el) { el.className = n ? 'count' : ''; el.textContent = n || ''; } }

window.addEventListener('hashchange', route);
window.addEventListener('DOMContentLoaded', () => {
  route();
  loadState().then(async (s) => {
    // schedules and the nightly update need to know what time it is at home
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!s.timezoneSet && tz) { await api('PUT', 'settings', { timezone: tz }).catch(() => {}); }
  }).catch(() => {});
});
