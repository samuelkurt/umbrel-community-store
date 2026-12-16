'use strict';
/* Home Resolver panel. Plain JavaScript, no build step. */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'));
const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)} %`);
const ms = (x) => (x == null ? '–' : x < 10 ? `${x.toFixed(1)} ms` : `${Math.round(x)} ms`);

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}
function duration(sec) {
  if (sec == null) return '–';
  if (sec < 60) return `${sec} s`;
  if (sec < 3600) return `${Math.floor(sec / 60)} min`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} h ${Math.floor((sec % 3600) / 60)} min`;
  return `${Math.floor(sec / 86400)} days ${Math.floor((sec % 86400) / 3600)} h`;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-resolver': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) { const e = new Error(data.error || `Error ${res.status}`); e.data = data; throw e; }
  return data;
}

function toast(text, err = false) {
  const t = document.createElement('div');
  t.className = `toast${err ? ' err' : ''}`;
  t.textContent = text;
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), err ? 9000 : 4000);
}

// Run an action from a button: disable it, show a toast on error.
async function act(btn, fn, busyText) {
  const old = btn.textContent;
  btn.disabled = true;
  if (busyText) btn.textContent = busyText;
  try { return await fn(); } catch (e) { toast(e.message, true); return null; } finally { btn.disabled = false; btn.textContent = old; }
}

function switchHtml(id, on) {
  return `<label class="switch"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><i></i></label>`;
}

/* ---------------------------------------------------------------- navigation */

const ICONS = {
  overview: '<path d="M3 13h8V3H3zM13 21h8V11h-8zM3 21h8v-6H3zM13 3v6h8V3z"/>',
  test: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  blocking: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>',
  names: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
};
const PAGES = [
  ['overview', 'Overview'], ['test', 'Test a name'], ['blocking', 'Blocklists'], ['names', 'Local names'], ['activity', 'Activity'], ['settings', 'Settings'],
];

let refreshTimer = null;
function route() {
  clearInterval(refreshTimer);
  const page = { log: 'activity' }[location.hash.slice(1)] || location.hash.slice(1) || 'overview';
  const known = PAGES.some(([id]) => id === page) ? page : 'overview';
  window.scrollTo(0, 0);
  $('#nav').innerHTML = PAGES.map(([id, label]) => `<a href="#${id}" class="${id === known ? 'on' : ''}"><svg viewBox="0 0 24 24">${ICONS[id]}</svg>${label}</a>`).join('');
  VIEWS[known]().catch((e) => { $('#main').innerHTML = `<div class="notice err">${esc(e.message)}</div>`; });
}
window.addEventListener('hashchange', route);
window.addEventListener('DOMContentLoaded', () => {
  route();
  api('GET', '/api/overview').then((o) => setSideAddress(o.primary)).catch(() => {});
});

/* ---------------------------------------------------------------- overview */

async function overview() {
  const draw = async () => {
    const o = await api('GET', '/api/overview');
    setSideAddress(o.primary);
    const u = o.unbound;
    const s = o.stats;
    const b = o.blocking;
    const problem = !u.running && u.problem ? `<div class="notice err"><b>Unbound is not running.</b> ${esc(u.problem.text)}</div>` : '';
    const applyErr = o.lastApply && !o.lastApply.ok ? `<div class="notice err"><b>The last change was not applied.</b> ${esc(o.lastApply.error)}</div>` : '';
    const paused = b.enabled && !b.active && b.pausedUntil;
    const pauseRow = !b.enabled ? '' : paused
      ? `<div class="notice warn row"><span class="grow"><b>Blocking is paused</b> until ${esc(clock(b.pausedUntil))}. Every name resolves.</span><button class="small" id="resume">Resume now</button></div>`
      : '';
    const blockCard = b.enabled
      ? `<div class="card kv"><div class="k">Blocked domains</div><div class="v">${paused ? 'Paused' : fmt(b.info && b.info.blocked)}</div><div class="s">${b.lists} list${b.lists === 1 ? '' : 's'} on${b.bypass ? `, ${b.bypass} device${b.bypass === 1 ? '' : 's'} skip it` : ''}</div>
          ${paused ? '' : `<div class="row small spaced-s"><select id="pausefor" aria-label="Pause blocking for"><option value="5">5 minutes</option><option value="30">30 minutes</option><option value="60">1 hour</option><option value="240">4 hours</option></select><button class="small" id="pause">Pause</button></div>`}</div>`
      : '<div class="card kv"><div class="k">Blocking</div><div class="v">Off</div><div class="s"><a href="#blocking">Turn on blocklists</a></div></div>';
    $('#main').innerHTML = `
      <div class="banner ${u.running ? 'online' : 'offline'}">
        <div class="info">
          <div class="name">Recursive DNS resolver (Unbound${u.version ? ' ' + esc(u.version) : ''})</div>
          <div class="st">${u.running ? 'Running' : 'Stopped'}</div>
          <div class="pl">${u.running ? `Up ${duration(u.uptime)} · asks the root name servers itself · DNSSEC on` : 'Devices that use this resolver cannot look up names right now.'}</div>
        </div>
        <div class="btns">
          <button id="flush" ${u.running ? '' : 'disabled'}>Clear cache</button>
          <button id="restart">Restart</button>
        </div>
      </div>
      ${problem}${applyErr}${pauseRow}
      ${dnsCard(o)}
      <div class="grid">
        <div class="card kv"><div class="k">Queries, 24 h</div><div class="v">${fmt(s.day.queries)}</div><div class="s">${fmt(s.sinceStart.queries)} since Unbound started</div></div>
        <div class="card kv"><div class="k">From the cache</div><div class="v">${pct(s.day.hitRate)}</div><div class="s">answered without asking the internet</div></div>
        <div class="card kv"><div class="k">Lookup time</div><div class="v">${ms(s.sinceStart.recursionAvgMs)}</div><div class="s">average when not cached</div></div>
        <div class="card kv"><div class="k">DNSSEC verified</div><div class="v">${fmt(s.sinceStart.secure)}</div><div class="s">${fmt(s.sinceStart.bogus)} rejected as forged</div></div>
        ${blockCard}
      </div>
      <div class="card">
        <div class="head"><h2>Queries per 15 minutes, last 24 hours</h2><span class="muted small">${s.sampledAt ? `updated ${ago(s.sampledAt)}` : ''}</span></div>
        <div class="chart" id="chart"></div>
      </div>`;
    drawChart($('#chart'), o.series);
    wireDnsCard();
    $('#flush').onclick = (e) => act(e.target, async () => { await api('POST', '/api/flush'); toast('Cache cleared.'); }, 'Clearing …');
    $('#restart').onclick = (e) => act(e.target, async () => { await api('POST', '/api/restart'); toast('Unbound restarted.'); await draw(); }, 'Restarting …');
    if ($('#pause')) $('#pause').onclick = (e) => act(e.target, async () => { await api('POST', '/api/blocking/pause', { minutes: Number($('#pausefor').value) }); toast('Blocking paused.'); await draw(); }, 'Pausing …');
    if ($('#resume')) $('#resume').onclick = (e) => act(e.target, async () => { await api('POST', '/api/blocking/pause', { minutes: 0 }); toast('Blocking is on again.'); await draw(); }, 'Resuming …');
  };
  await draw();
  // keep the page fresh, but never while you are reading a setup guide or running the device check
  refreshTimer = setInterval(() => { if (!document.hidden && !$('details.guide[open]') && !checking) draw().catch(() => {}); }, 20000);
}

const KIND_LABEL = { lan: 'Home network', ipv6: 'IPv6', tailscale: 'Tailscale' };

// "Use this DNS server": the addresses, copy buttons, the device check and a guide per device type.
function dnsCard(o) {
  const lan = o.addresses.filter((a) => a.kind === 'lan');
  const v6 = o.addresses.filter((a) => a.kind === 'ipv6');
  const ts = o.addresses.filter((a) => a.kind === 'tailscale');
  const row = (a, big) => `<div class="dnsrow${big ? ' big' : ''}"><code>${esc(a.address)}</code><button class="small copy" data-copy="${esc(a.address)}">Copy</button>
    <span class="muted small">${esc(KIND_LABEL[a.kind])}${a.iface ? ` · ${esc(a.iface)}` : ''}</span></div>`;
  const main = lan[0] || o.addresses[0];
  const ip = main ? main.address : 'the Umbrel\'s address';
  const ip6 = v6[0] ? v6[0].address : null;
  const tsip = ts[0] ? ts[0].address : null;
  return `
    <div class="card dns">
      <h2>Your DNS server</h2>
      ${main ? `<p class="muted small">Enter this address as the DNS server, in your router (all devices at once) or on a single device.</p>
        ${row(main, true)}
        ${[...lan.slice(1), ...v6, ...ts].map((a) => row(a, false)).join('')}`
    : '<p class="notice warn">No network address found yet. Check Settings → Listen on.</p>'}
      <div class="row spaced">
        <button id="devcheck">Is this device using it?</button>
        <span id="devres" class="small" aria-live="polite"></span>
      </div>
      <details class="guide"><summary>Router (recommended: every device at once)</summary>
        <ol class="steps small">
          <li>Give the Umbrel a fixed address in the router (DHCP reservation), so <code>${esc(ip)}</code> does not change.</li>
          <li>Open the router's LAN or DHCP settings and set the DNS server handed to devices to <code>${esc(ip)}</code>. Enter it as the <b>only</b> DNS server: with a second one (the router itself, 1.1.1.1), devices use both, and part of the lookups skip the resolver.</li>
          <li>FRITZ!Box: Home Network → Network → Network Settings → IPv4 Settings (Additional Settings): <i>Local DNS server</i> = <code>${esc(ip)}</code>.${ip6 ? ` For IPv6: IPv6 Settings → <i>Local DNS server</i> = <code>${esc(ip6)}</code>.` : ''}</li>
          <li>IPv6: many routers also announce themselves as DNS server over IPv6, and devices then ask the router. ${ip6 ? `Enter <code>${esc(ip6)}</code> there too,` : 'Set the Umbrel there too, or turn off'} DNS in the router's IPv6 (RDNSS / DHCPv6) settings.</li>
          <li>Devices pick it up when they renew their address: reconnect Wi-Fi, or wait up to a day. Then use the check above.</li>
        </ol>
        <p class="small muted">Do not enter the Umbrel as the router's own (internet/WAN) DNS server: then the router, and maybe the Umbrel itself, can no longer resolve names when the app is stopped or updating.</p>
      </details>
      <details class="guide"><summary>Windows 11</summary>
        <ol class="steps small"><li>Settings → Network &amp; internet → Wi-Fi or Ethernet → your network (Hardware properties).</li>
          <li>DNS server assignment → Edit → Manual → IPv4 on → Preferred DNS: <code>${esc(ip)}</code> → Save.</li></ol></details>
      <details class="guide"><summary>macOS</summary>
        <ol class="steps small"><li>System Settings → Wi-Fi (or Network → your connection) → Details… → DNS.</li>
          <li>Remove the other servers with −, add <code>${esc(ip)}</code> with +, then OK.</li></ol></details>
      <details class="guide"><summary>iPhone and iPad</summary>
        <ol class="steps small"><li>Settings → Wi-Fi → ⓘ next to your network → Configure DNS → Manual.</li>
          <li>Delete the other servers, Add Server: <code>${esc(ip)}</code>, Save. This works per Wi-Fi network.</li>
          <li>iCloud Private Relay and VPN apps send lookups past the resolver.</li></ol></details>
      <details class="guide"><summary>Android</summary>
        <ol class="steps small"><li>Settings → Network → Private DNS: <b>Off</b> or <b>Automatic</b>. A Private DNS provider name sends every lookup past the resolver.</li>
          <li>Per Wi-Fi network (Edit → Advanced → IP settings: Static) you can enter DNS 1 = <code>${esc(ip)}</code>, but then the address must be typed in as well. The router setting is easier.</li></ol></details>
      <details class="guide"><summary>Linux</summary>
        <ol class="steps small"><li>NetworkManager: <code>nmcli con mod "&lt;connection&gt;" ipv4.dns ${esc(ip)} ipv4.ignore-auto-dns yes</code>, then reconnect.</li>
          <li>Or in the network settings of your desktop: IPv4 → DNS: <code>${esc(ip)}</code>, Automatic DNS off.</li></ol></details>
      ${tsip ? `<details class="guide"><summary>Tailscale (devices away from home)</summary>
        <ol class="steps small"><li>Tailscale admin console → DNS → Nameservers → Add nameserver → Custom: <code>${esc(tsip)}</code>.</li>
          <li>Turn on <i>Override local DNS</i>, so devices use it while they are connected to Tailscale.</li>
          <li>100.64.0.0/10 is allowed by default (Settings → Who may ask).</li></ol></details>` : ''}
      <details class="guide"><summary>Browsers with "secure DNS"</summary>
        <p class="small">Chrome and Edge (<i>Use secure DNS</i>) and Firefox (<i>DNS over HTTPS</i>) can send lookups to their own provider. Set them to the system default / Off, otherwise blocking and local names do not work in that browser.</p></details>
    </div>`;
}

let checking = false;
function wireDnsCard() {
  $$('[data-copy]').forEach((b) => { b.onclick = () => copyText(b.dataset.copy).then(() => toast(`${b.dataset.copy} copied.`), () => toast('Copying is not possible here; select the address instead.', true)); });
  $('#devcheck').onclick = (e) => act(e.target, async () => {
    checking = true;
    try {
      const out = $('#devres');
      out.className = 'small';
      out.textContent = 'Checking …';
      const { token, zone } = await api('POST', '/api/device-check');
      // the browser looks the name up through the device's own DNS settings; the image itself never loads
      const img = new Image();
      img.src = `${location.protocol}//${token}.${zone}/check.png`;
      let r = null;
      for (let i = 0; i < 10; i++) {
        await new Promise((res) => setTimeout(res, 700));
        r = await api('GET', `/api/device-check?token=${token}`);
        if (r.seen) break;
      }
      if (r.seen) {
        const who = `${esc(r.client)}${r.name ? ` (${esc(r.name)})` : ''}`;
        const viaRouter = r.browser && r.browser !== r.client;
        out.className = 'small ok-text';
        out.innerHTML = `✓ Yes. Its lookups arrive from ${who}${viaRouter ? '. That is not this device\'s own address: probably your router, which forwards the lookups. It works, but every device then looks like the router.' : '.'}`;
      } else {
        out.className = 'small err-text';
        out.innerHTML = '✗ No lookup from this device reached the resolver. Check its DNS settings (guides below), the router, and "secure DNS" in this browser.';
      }
    } finally { checking = false; }
  }, 'Checking …');
}

function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  // plain http (umbrel.local): the old way
  return new Promise((resolve, reject) => {
    const t = document.createElement('textarea');
    t.value = text;
    t.setAttribute('readonly', '');
    t.className = 'offscreen';
    document.body.appendChild(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    if (ok) resolve(); else reject(new Error('copy failed'));
  });
}

function clock(iso) { return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }

// the DNS address under the app name, on every page
function setSideAddress(ip) {
  const el = $('#sideip');
  if (!el) return;
  el.innerHTML = ip ? `DNS server <code>${esc(ip)}</code>` : '';
}

// One series (queries), 96 bars of 15 minutes. Hover shows the numbers; the table below the chart has them too.
function drawChart(el, series) {
  // 5-minute buckets into quarter hours on the clock (:00, :15, :30, :45)
  const Q = 15 * 60 * 1000;
  const bins = [];
  for (const p of series) {
    const t = Math.floor(p.t / Q) * Q;
    const last = bins[bins.length - 1];
    if (last && last.t === t) { last.queries += p.queries; last.hits += p.hits; } else bins.push({ t, queries: p.queries, hits: p.hits });
  }
  const max = Math.max(1, ...bins.map((b) => b.queries));
  const nice = (() => { const p = 10 ** Math.floor(Math.log10(max)); for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= max) return m * p; return max; })();
  const W = Math.max(320, Math.round(el.clientWidth || 960)); const H = 180; const left = 44; const bottom = 22; const top = 6;
  const plotW = W - left; const plotH = H - bottom - top;
  const slot = plotW / bins.length;
  const bw = Math.max(1, slot - 2); // 2px gap between bars
  const y = (v) => top + plotH - (v / nice) * plotH;
  const ticks = [0, nice / 2, nice];
  const every = W < 560 ? 8 : 4; // hours between axis labels
  const hourLabels = bins.map((b, i) => ({ i, d: new Date(b.t) })).filter(({ d }) => d.getMinutes() === 0 && d.getHours() % every === 0);
  const tf = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  el.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Bar chart of queries per 15 minutes over the last 24 hours">
      <g class="grid">${ticks.map((t) => `<line x1="${left}" x2="${W}" y1="${y(t)}" y2="${y(t)}"/>`).join('')}</g>
      <g class="axis">${ticks.map((t) => `<text x="${left - 6}" y="${y(t) + 4}" text-anchor="end">${fmt(t)}</text>`).join('')}
        ${hourLabels.map(({ i, d }) => `<text x="${left + i * slot}" y="${H - 6}" text-anchor="start">${tf(d)}</text>`).join('')}</g>
      <g>${bins.map((b, i) => {
        const h = Math.max(0, top + plotH - y(b.queries));
        if (!h) return '';
        const x = left + i * slot + 1; const r = Math.min(4, bw / 2, h);
        // rounded top, square base on the axis
        return `<path class="bar" data-i="${i}" d="M${x},${top + plotH} V${top + plotH - h + r} Q${x},${top + plotH - h} ${x + r},${top + plotH - h} H${x + bw - r} Q${x + bw},${top + plotH - h} ${x + bw},${top + plotH - h + r} V${top + plotH} Z"/>`;
      }).join('')}</g>
      <g>${bins.map((b, i) => `<rect class="hit" data-i="${i}" x="${left + i * slot}" y="${top}" width="${slot}" height="${plotH}"/>`).join('')}</g>
    </svg>
    <div class="tip" hidden></div>
    <details class="tbl"><summary>Show as table (per hour)</summary>
      <table class="t"><thead><tr><th>Hour</th><th class="num">Queries</th><th class="num">From cache</th></tr></thead><tbody>
      ${(() => {
        const hours = new Map();
        for (const b of bins) { const t = Math.floor(b.t / 3600000) * 3600000; const x = hours.get(t) || { q: 0, h: 0 }; x.q += b.queries; x.h += b.hits; hours.set(t, x); }
        return [...hours].reverse().map(([t, x]) => `<tr><td>${tf(new Date(t))}</td><td class="num">${fmt(x.q)}</td><td class="num">${x.q ? pct(x.h / x.q) : '–'}</td></tr>`).join('');
      })()}
      </tbody></table></details>`;
  const tip = $('.tip', el);
  const svg = $('svg', el);
  for (const r of $$('.hit', el)) {
    r.addEventListener('mouseenter', () => {
      const i = Number(r.dataset.i); const b = bins[i];
      $$('.bar', el).forEach((p) => p.classList.toggle('hl', p.dataset.i === r.dataset.i));
      const end = new Date(b.t + 15 * 60 * 1000);
      tip.innerHTML = `${tf(new Date(b.t))}–${tf(end)}<br><b>${fmt(b.queries)}</b> queries · <b>${b.queries ? pct(b.hits / b.queries) : '–'}</b> from cache`;
      const box = svg.getBoundingClientRect(); const host = el.getBoundingClientRect();
      const px = box.left - host.left + ((left + (i + 0.5) * slot) / W) * box.width;
      tip.style.left = `${Math.min(Math.max(px, 90), host.width - 90)}px`;
      tip.style.top = `${box.top - host.top + (y(b.queries) / H) * box.height}px`;
      tip.hidden = false;
    });
  }
  svg.addEventListener('mouseleave', () => { tip.hidden = true; $$('.bar', el).forEach((p) => p.classList.remove('hl')); });
  // redraw at the new width when the window changes size (text in the chart must not stretch)
  if (!el.dataset.watch) {
    el.dataset.watch = '1';
    let last = W;
    new ResizeObserver(() => { const w = Math.round(el.clientWidth); if (Math.abs(w - last) > 8 && el.isConnected) { last = w; const open = $('details', el)?.open; drawChart(el, series); if (open) $('details', el).open = true; } }).observe(el);
  }
}

/* ---------------------------------------------------------------- test a name */

async function testPage() {
  $('#main').innerHTML = `
    <div class="head"><div><h1>Test a name</h1><p class="sub">Asks this resolver, like a device on your network would, and shows which of your lists block or allow the name.</p></div></div>
    <div class="card">
      <form id="q" class="row">
        <input type="text" id="name" class="grow" placeholder="example.com or an IP address for PTR" autocomplete="off" spellcheck="false" required>
        <select id="type">${['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SOA', 'PTR', 'SRV', 'HTTPS', 'CAA', 'DS', 'DNSKEY'].map((t) => `<option>${t}</option>`).join('')}</select>
        <button class="primary" id="go">Look up</button>
      </form>
      <div id="res"></div>
    </div>
    <div class="card">
      <div class="head"><div><h2>DNSSEC check</h2><p class="muted small">Looks up a correctly signed domain (it must be verified) and a deliberately broken one (it must be refused).</p></div>
      <button id="dnssec">Run check</button></div>
      <div id="dres"></div>
    </div>`;
  const lookup = () => act($('#go'), async () => {
    const r = await api('POST', '/api/test', { name: $('#name').value, type: $('#type').value });
    const blockedAnswer = r.answer.some((a) => a.data === '0.0.0.0' || a.data === '::');
    const L = r.lists;
    const blocked = !!(L && L.active && L.blockedBy.length && !L.allowedBy.length) || blockedAnswer;
    const chips = [
      `<span class="chip ${r.rcode === 'NOERROR' ? 'ok' : r.rcode === 'NXDOMAIN' ? 'warn' : 'err'}">${esc(r.rcode)}</span>`,
      r.flags.ad ? '<span class="chip ok">DNSSEC verified</span>' : '<span class="chip">not DNSSEC signed</span>',
      r.flags.aa && !blocked ? '<span class="chip">answered locally</span>' : '',
      blocked ? '<span class="chip err">blocked</span>' : '',
      `<span class="chip">${ms(r.ms)} · ${r.transport.toUpperCase()}</span>`,
    ].join('');
    const rows = r.answer.filter((a) => a.type !== 'RRSIG');
    const meaning = blocked ? ''
      : r.rcode === 'NXDOMAIN' ? 'This name does not exist.'
        : r.rcode === 'SERVFAIL' ? 'The lookup failed. With DNSSEC this often means the answer was forged or the domain is misconfigured.'
          : r.rcode === 'REFUSED' ? 'The resolver refused. The panel asks from 127.0.0.1, which is always allowed, so this is unusual.' : '';
    let lists = '';
    if (L && (L.blockedBy.length || L.allowedBy.length)) {
      const item = (x) => `<li><b>${esc(x.name)}</b> <span class="muted">(${x.source === 'custom' ? 'your list' : 'from the internet'})</span>: <code>${esc(x.rule)}</code>${x.rule !== r.name ? ' <span class="muted">(a parent domain)</span>' : ''}</li>`;
      lists = `<div class="notice ${L.allowedBy.length ? 'ok' : 'err'} small">
        ${L.blockedBy.length ? `<div>Blocked by:</div><ul>${L.blockedBy.map(item).join('')}</ul>` : ''}
        ${L.allowedBy.length ? `<div>${L.blockedBy.length ? 'But allowed by' : 'Allowed by'}:</div><ul>${L.allowedBy.map(item).join('')}</ul>` : ''}
        ${!L.active ? '<div>Blocking is paused right now.</div>' : ''}
        ${L.bypass.length ? `<div class="muted">Devices that skip blocking: ${L.bypass.map(esc).join(', ')}</div>` : ''}
        ${L.blockedBy.length && !L.allowedBy.length ? `<div class="row spaced-s"><button class="small" id="allowit">Always allow ${esc(r.name)}</button><span class="muted">adds it to your list "Allowed from the panel"</span></div>` : ''}
      </div>`;
    }
    $('#res').innerHTML = `<div class="answer"><div class="flags">${chips}</div>
      ${meaning ? `<p class="muted small">${esc(meaning)}</p>` : ''}
      ${lists}
      ${rows.length ? `<table class="t"><thead><tr><th>Name</th><th>Type</th><th class="num">TTL</th><th>Answer</th></tr></thead><tbody>
        ${rows.map((a) => `<tr><td class="mono">${esc(a.name)}</td><td>${esc(a.type)}</td><td class="num">${fmt(a.ttl)}</td><td class="mono">${esc(a.data)}</td></tr>`).join('')}</tbody></table>`
    : (r.rcode === 'NOERROR' ? '<p class="empty">The name exists but has no record of this type.</p>' : '')}</div>`;
    if ($('#allowit')) {
      $('#allowit').onclick = (e) => act(e.target, async () => {
        await api('POST', '/api/allow-name', { name: r.name });
        toast(`${r.name} is allowed now.`);
        lookup();
      }, 'Allowing …');
    }
  }, 'Looking up …');
  $('#q').onsubmit = (ev) => { ev.preventDefault(); lookup(); };
  $('#dnssec').onclick = (e) => act(e.target, async () => {
    const r = await api('POST', '/api/dnssec-check');
    const line = (x, want) => `<li>${x.ok ? '✓' : '✗'} <code>${esc(x.name)}</code>: ${esc(x.error || x.rcode)}${x.ad ? ', verified' : ''} <span class="muted">(expected: ${want})</span></li>`;
    $('#dres').innerHTML = `<div class="notice ${r.ok ? 'ok' : 'err'}"><b>${r.ok ? 'DNSSEC validation works.' : 'DNSSEC validation does not work as expected.'}</b>
      <ul class="small">${line(r.good, 'verified')}${line(r.bad, 'SERVFAIL')}</ul></div>`;
  }, 'Checking …');
}

/* ---------------------------------------------------------------- blocklists */

async function blockingPage() {
  const { settings, presets, block } = await api('GET', '/api/settings');
  const b = JSON.parse(JSON.stringify(settings.blocking));
  b.bypass = b.bypass.join('\n');
  let editing = null; // { id|null, name, kind, text } while the list editor is open

  const render = () => {
    keepText();
    const urls = new Set(b.lists.map((l) => l.url));
    const paused = b.enabled && b.pausedUntil && Date.parse(b.pausedUntil) > Date.now();
    const status = (l) => {
      if (l.error) return `<span class="chip err">error</span> <span class="small muted">${esc(l.error)}</span>`;
      if (!l.updatedAt) return '<span class="chip">not downloaded yet</span>';
      return `<span class="chip ok">${fmt(l.count)} domains</span> <span class="small muted">changed ${ago(l.updatedAt)}, checked ${ago(l.checkedAt)}</span>`;
    };
    const kindSel = (attr, i, kind) => `<select class="kind" ${attr}="${i}" aria-label="Type"><option value="block" ${kind === 'block' ? 'selected' : ''}>Block</option><option value="allow" ${kind === 'allow' ? 'selected' : ''}>Allow</option></select>`;
    $('#main').innerHTML = `
      <div class="head"><div><h1>Blocklists</h1><p class="sub">Names on a block list get no real answer, so ads, trackers and malware hosts cannot be reached. Names on an allow list always work. Each entry covers its subdomains too.</p></div></div>
      ${b.enabled && block ? `<div class="notice info">${paused ? `<b>Paused until ${esc(clock(b.pausedUntil))}.</b> ` : ''}${fmt(block.blocked)} domains are blocked (${fmt(block.total)} entries on block lists, ${fmt(block.dropped)} of them already covered by a parent domain or allowed; ${fmt(block.allowed)} entries on allow lists).${block.truncated ? ` <b>${fmt(block.truncated)} entries were left out:</b> the limit is 1,000,000.` : ''}${block.missing ? ` ${block.missing} list(s) are not downloaded yet.` : ''}</div>` : ''}
      <div class="card">
        <div class="opt"><div class="txt"><b>Use blocklists</b><small>Off: the resolver answers every name.</small></div><div class="ctl">${switchHtml('en', b.enabled)}</div></div>
        <div class="opt"><div class="txt"><b>Answer for blocked names</b><small>0.0.0.0 makes apps give up at once. "Does not exist" (NXDOMAIN) is the stricter, more honest answer.</small></div>
          <div class="ctl"><select id="ans"><option value="null" ${b.answer === 'null' ? 'selected' : ''}>0.0.0.0 / ::</option><option value="nxdomain" ${b.answer === 'nxdomain' ? 'selected' : ''}>Does not exist</option></select></div></div>
        <div class="opt"><div class="txt"><b>Update the lists every day</b><small>Downloads only what changed.</small></div><div class="ctl">${switchHtml('auto', b.autoUpdate)}</div></div>
        <div class="opt"><div class="txt"><b>Pause blocking</b><small>${paused ? `Paused until ${esc(clock(b.pausedUntil))}.` : 'Lets every name through for a while, then blocks again by itself.'}</small></div>
          <div class="ctl">${paused ? '<button class="small" id="resume">Resume now</button>'
    : `<span class="row"><select id="pausefor" aria-label="Pause for"><option value="5">5 min</option><option value="30">30 min</option><option value="60">1 hour</option><option value="240">4 hours</option></select><button class="small" id="pause" ${settings.blocking.enabled ? '' : 'disabled'}>Pause</button></span>`}</div></div>
      </div>

      <div class="card">
        <div class="head"><h2>Your own lists</h2><button class="small" id="newlist">+ New list</button></div>
        <p class="muted small">Lists you write or import yourself, as block lists or allow lists. One domain per line; <code>*.example.com</code>, hosts-file lines (<code>0.0.0.0 example.com</code>) and <code>||example.com^</code> work too. <code>#</code> starts a comment.</p>
        ${editing ? editorHtml() : ''}
        ${b.custom.length ? `<table class="t"><thead><tr><th>On</th><th>List</th><th>Type</th><th class="num">Entries</th><th></th></tr></thead><tbody>
          ${b.custom.map((c, i) => `<tr><td><input type="checkbox" data-con="${i}" ${c.enabled ? 'checked' : ''} aria-label="Use ${esc(c.name)}"></td>
            <td><b>${esc(c.name)}</b>${c.updatedAt ? `<br><span class="small muted">changed ${ago(c.updatedAt)}</span>` : ''}</td>
            <td>${kindSel('data-ckind', i, c.kind)}</td><td class="num">${fmt(c.count)}</td>
            <td class="acts"><button class="small" data-cedit="${i}">Edit</button> <button class="small ghost" data-cdel="${i}">Delete</button></td></tr>`).join('')}</tbody></table>`
    : (editing ? '' : '<p class="empty">No lists of your own yet.</p>')}
      </div>

      <div class="card">
        <div class="head"><h2>Lists from the internet</h2><button id="upd" ${b.lists.length ? '' : 'disabled'}>Update now</button></div>
        ${b.lists.length ? `<table class="t"><thead><tr><th>On</th><th>List</th><th>Type</th><th>Status</th><th></th></tr></thead><tbody>
          ${b.lists.map((l, i) => `<tr><td><input type="checkbox" data-on="${i}" ${l.enabled ? 'checked' : ''} aria-label="Use ${esc(l.name)}"></td>
            <td><b>${esc(l.name)}</b><br><span class="small muted mono">${esc(l.url)}</span></td><td>${kindSel('data-kind', i, l.kind)}</td><td>${status(l)}</td>
            <td class="acts"><button class="small ghost" data-del="${i}">Remove</button></td></tr>`).join('')}</tbody></table>`
    : '<p class="empty">No lists yet. Pick one below; HaGeZi Normal is a good start.</p>'}
        <h2 class="spaced small muted">Add a suggested list</h2>
        <div class="row">${presets.map((p, i) => `<button class="small" data-preset="${i}" ${urls.has(p.url) ? 'disabled' : ''} title="${esc(p.note)}">+ ${esc(p.name)}</button>`).join('')}</div>
        <form id="add" class="row spaced">
          <input type="text" id="lname" placeholder="Name (optional)">
          <input type="url" id="lurl" class="grow" placeholder="https://… (hosts file, one domain per line, or ||domain^ rules)">
          <select id="lkind" aria-label="Type"><option value="block">Block list</option><option value="allow">Allow list</option></select>
          <button>Add list</button>
        </form>
      </div>

      <div class="card">
        <label class="f"><span>Devices that skip blocking</span>
          <textarea id="bypass" spellcheck="false" placeholder="192.168.1.40&#10;192.168.1.64/28">${esc(b.bypass)}</textarea>
          <small>One address or network per line, for example a work laptop or a TV that breaks with blocking. They still use the resolver (local names, DNSSEC, privacy), only the block lists do not apply to them. Give them a fixed address in the router.</small></label>
      </div>
      <div class="savebar"><span class="muted small">Saving applies the settings and lists at once; new lists are downloaded first. Your own lists are saved with their own button.</span><button class="primary" id="save">Save</button></div>`;
    wire();
  };

  const editorHtml = () => `
    <div class="editor card">
      <div class="row">
        <input type="text" id="ename" class="grow" placeholder="Name of the list" value="${esc(editing.name)}">
        <select id="ekind" aria-label="Type"><option value="block" ${editing.kind === 'block' ? 'selected' : ''}>Block list</option><option value="allow" ${editing.kind === 'allow' ? 'selected' : ''}>Allow list</option></select>
      </div>
      <textarea id="etext" class="tall" spellcheck="false" placeholder="ads.example.com&#10;*.tracker.example&#10;# a comment">${esc(editing.text)}</textarea>
      <div class="row">
        <span class="small muted grow" id="ecount"></span>
        <label class="btnlike small">Import a file …<input type="file" id="efile" accept=".txt,.list,.hosts,.conf,text/plain"></label>
        <button class="small ghost" id="ecancel">Cancel</button>
        <button class="small primary" id="esave">${editing.id ? 'Save list' : 'Create list'}</button>
      </div>
    </div>`;

  // textareas and inputs hold their text until saved
  function keepText() {
    if ($('#bypass')) b.bypass = $('#bypass').value;
    if (editing && $('#etext')) { editing.text = $('#etext').value; editing.name = $('#ename').value; editing.kind = $('#ekind').value; }
  }

  function countEntries(text) {
    return text.split(/\r?\n/).filter((l) => { const t = l.trim(); return t && !t.startsWith('#') && !t.startsWith('!'); }).length;
  }

  function wire() {
    $('#en').onchange = (e) => { b.enabled = e.target.checked; };
    $('#ans').onchange = (e) => { b.answer = e.target.value; };
    $('#auto').onchange = (e) => { b.autoUpdate = e.target.checked; };
    $$('[data-on]').forEach((c) => { c.onchange = () => { b.lists[c.dataset.on].enabled = c.checked; }; });
    $$('[data-kind]').forEach((c) => { c.onchange = () => { b.lists[c.dataset.kind].kind = c.value; }; });
    $$('[data-con]').forEach((c) => { c.onchange = () => { b.custom[c.dataset.con].enabled = c.checked; }; });
    $$('[data-ckind]').forEach((c) => { c.onchange = () => { b.custom[c.dataset.ckind].kind = c.value; }; });
    $$('[data-del]').forEach((c) => { c.onclick = () => { b.lists.splice(Number(c.dataset.del), 1); render(); }; });
    $$('[data-preset]').forEach((c) => { c.onclick = () => { const p = presets[c.dataset.preset]; b.lists.push({ name: p.name, url: p.url, kind: 'block', enabled: true }); render(); }; });
    $('#add').onsubmit = (ev) => {
      ev.preventDefault();
      const url = $('#lurl').value.trim();
      if (!url) return;
      b.lists.push({ name: $('#lname').value.trim() || undefined, url, kind: $('#lkind').value, enabled: true });
      render();
    };
    $('#newlist').onclick = () => { editing = { id: null, name: '', kind: 'block', text: '' }; render(); $('#ename').focus(); };
    $$('[data-cedit]').forEach((c) => {
      c.onclick = () => act(c, async () => {
        const meta = b.custom[c.dataset.cedit];
        const full = await api('GET', `/api/custom/${meta.id}`);
        editing = { id: meta.id, name: meta.name, kind: meta.kind, text: full.text };
        render();
        $('#etext').focus();
      });
    });
    $$('[data-cdel]').forEach((c) => {
      c.onclick = () => {
        const meta = b.custom[c.dataset.cdel];
        if (!confirm(`Delete the list "${meta.name}" and its ${meta.count} entries?`)) return;
        act(c, async () => {
          const r = await api('DELETE', `/api/custom/${meta.id}`);
          b.custom = r.settings.blocking.custom;
          if (editing && editing.id === meta.id) editing = null;
          toast('List deleted.');
          render();
        });
      };
    });
    if (editing) {
      const upd = () => { $('#ecount').textContent = `${fmt(countEntries($('#etext').value))} entries`; };
      $('#etext').oninput = upd;
      upd();
      $('#efile').onchange = (e) => {
        const f = e.target.files[0];
        if (!f) return;
        if (f.size > 30 * 1024 * 1024) { toast('The file is larger than 30 MB.', true); return; }
        const r = new FileReader();
        r.onload = () => {
          const t = $('#etext');
          t.value = t.value.trim() ? `${t.value.replace(/\n*$/, '')}\n# imported from ${f.name}\n${r.result}` : String(r.result);
          if (!$('#ename').value.trim()) $('#ename').value = f.name.replace(/\.[^.]+$/, '');
          upd();
          toast(`${f.name} imported. Save the list to use it.`);
        };
        r.readAsText(f);
      };
      $('#ecancel').onclick = () => { editing = null; render(); };
      $('#esave').onclick = (e) => act(e.target, async () => {
        keepText();
        if (!editing.name.trim()) throw new Error('Give the list a name.');
        const body = { name: editing.name.trim(), kind: editing.kind, text: editing.text };
        const r = editing.id ? await api('PUT', `/api/custom/${editing.id}`, body) : await api('POST', '/api/custom', { ...body, enabled: true });
        b.custom = r.settings.blocking.custom;
        const saved = b.custom.find((c) => c.id === (editing.id || r.id));
        toast(`"${saved.name}" saved: ${fmt(saved.count)} entries.${b.enabled ? '' : ' Turn on "Use blocklists" to use it.'}`);
        editing = null;
        render();
      }, 'Saving …');
    }
    $('#upd').onclick = (e) => act(e.target, async () => {
      const r = await api('POST', '/api/blocking/update', { force: true });
      const errs = r.lists.filter((l) => l.error);
      toast(errs.length ? `${errs.length} list(s) could not be downloaded.` : 'Lists updated.', errs.length > 0);
      await blockingPage();
    }, 'Downloading …');
    if ($('#pause')) $('#pause').onclick = (e) => act(e.target, async () => { await api('POST', '/api/blocking/pause', { minutes: Number($('#pausefor').value) }); toast('Blocking paused.'); await blockingPage(); }, 'Pausing …');
    if ($('#resume')) $('#resume').onclick = (e) => act(e.target, async () => { await api('POST', '/api/blocking/pause', { minutes: 0 }); toast('Blocking is on again.'); await blockingPage(); }, 'Resuming …');
    $('#save').onclick = (e) => act(e.target, async () => {
      keepText();
      const r = await api('PUT', '/api/blocking', { enabled: b.enabled, answer: b.answer, autoUpdate: b.autoUpdate, lists: b.lists, custom: b.custom, bypass: b.bypass });
      const errs = r.settings.blocking.lists.filter((l) => l.enabled && l.error);
      toast(errs.length ? `Saved, but ${errs.length} list(s) could not be downloaded.` : 'Saved and applied.', errs.length > 0);
      await blockingPage();
    }, 'Applying …');
  }
  render();
}

/* ---------------------------------------------------------------- local names */

async function namesPage() {
  const { settings } = await api('GET', '/api/settings');
  const names = settings.localNames.map((x) => ({ ...x }));
  const zones = settings.forwardZones.map((x) => ({ ...x }));
  const render = () => {
    $('#main').innerHTML = `
      <div class="head"><div><h1>Local names</h1><p class="sub">Names for devices in your home that the internet does not know.</p></div></div>
      <div class="card">
        <h2>Your own names</h2>
        <p class="muted small">For example <code>nas.home.arpa</code> → <code>192.168.1.20</code>. <code>home.arpa</code> is the name space reserved for home networks. Reverse lookups (IP → name) work too.</p>
        <table class="t"><thead><tr><th>Name</th><th>IP address</th><th></th></tr></thead><tbody>
          ${names.map((n, i) => `<tr><td><input type="text" data-n="${i}" data-k="name" value="${esc(n.name)}" spellcheck="false"></td>
            <td><input type="text" data-n="${i}" data-k="ip" value="${esc(n.ip)}" spellcheck="false"></td>
            <td class="acts"><button class="small ghost" data-ndel="${i}">Remove</button></td></tr>`).join('')}
        </tbody></table>
        ${names.length ? '' : '<p class="empty">No names yet.</p>'}
        <button class="small" id="nadd">+ Add name</button>
      </div>
      <div class="card">
        <h2>Ask the router for its own domain</h2>
        <p class="muted small">Many routers give devices names under their own domain (<code>fritz.box</code>, <code>lan</code>, <code>home</code>). Enter that domain and the router's address, and those names keep working.
        For reverse lookups add the reverse zone too, for example <code>178.168.192.in-addr.arpa</code> for 192.168.178.x.</p>
        <table class="t"><thead><tr><th>Domain</th><th>Ask this server</th><th></th></tr></thead><tbody>
          ${zones.map((z, i) => `<tr><td><input type="text" data-z="${i}" data-k="domain" value="${esc(z.domain)}" spellcheck="false"></td>
            <td><input type="text" data-z="${i}" data-k="server" value="${esc(z.server)}" spellcheck="false"></td>
            <td class="acts"><button class="small ghost" data-zdel="${i}">Remove</button></td></tr>`).join('')}
        </tbody></table>
        ${zones.length ? '' : '<p class="empty">None.</p>'}
        <button class="small" id="zadd">+ Add domain</button>
      </div>
      <div class="savebar"><span class="muted small">Saving applies the change; the cache is kept.</span><button class="primary" id="save">Save</button></div>`;
    $$('[data-n]').forEach((el) => { el.oninput = () => { names[el.dataset.n][el.dataset.k] = el.value; }; });
    $$('[data-z]').forEach((el) => { el.oninput = () => { zones[el.dataset.z][el.dataset.k] = el.value; }; });
    $$('[data-ndel]').forEach((el) => { el.onclick = () => { names.splice(Number(el.dataset.ndel), 1); render(); }; });
    $$('[data-zdel]').forEach((el) => { el.onclick = () => { zones.splice(Number(el.dataset.zdel), 1); render(); }; });
    $('#nadd').onclick = () => { names.push({ name: '', ip: '' }); render(); $$('[data-k=name]').pop().focus(); };
    $('#zadd').onclick = () => { zones.push({ domain: '', server: '' }); render(); $$('[data-k=domain]').pop().focus(); };
    $('#save').onclick = (e) => act(e.target, async () => {
      const keep = (rows, a, b2) => rows.filter((r) => String(r[a]).trim() || String(r[b2]).trim());
      await api('PUT', '/api/settings', { localNames: keep(names, 'name', 'ip'), forwardZones: keep(zones, 'domain', 'server') });
      toast('Saved and applied.');
      await namesPage();
    }, 'Applying …');
  };
  render();
}

/* ---------------------------------------------------------------- settings */

async function settingsPage() {
  const { settings: s, addresses, listen, ipv6, defaults } = await api('GET', '/api/settings');
  const lan = addresses.filter((a) => a.scope === 'lan');
  $('#main').innerHTML = `
    <div class="head"><div><h1>Settings</h1><p class="sub">The resolver asks the root name servers itself (recursive), checks DNSSEC and keeps a cache. No DNS provider sees your lookups.</p></div></div>
    <div class="card">
      <h2>Listen on</h2>
      <div class="opt"><div class="txt"><b>Addresses</b><small>Automatic follows the Umbrel's network addresses when they change. 127.0.0.1 is always on.</small></div>
        <div class="ctl"><select id="lmode"><option value="auto" ${s.listen.mode === 'auto' ? 'selected' : ''}>Automatic</option><option value="manual" ${s.listen.mode === 'manual' ? 'selected' : ''}>Only the ones I pick</option></select></div></div>
      <div id="lpick">
        ${lan.map((a) => `<label class="row small"><input type="checkbox" data-ip="${esc(a.address)}" ${(s.listen.mode === 'manual' ? s.listen.addresses : listen).includes(a.address) ? 'checked' : ''}>
          <code>${esc(a.address)}</code> <span class="muted">${esc(a.iface)}${a.family === 6 && !ipv6 ? ' (IPv6 is off)' : ''}</span></label>`).join('') || '<p class="empty">No network addresses found.</p>'}
      </div>
      <p class="muted small">Listening now: <code>127.0.0.1</code> ${listen.map((ip) => `<code>${esc(ip)}</code>`).join(' ')}</p>
    </div>
    <div class="card">
      <h2>Who may ask</h2>
      <label class="f"><span>Allowed networks</span>
        <textarea id="allow" spellcheck="false">${esc(s.allow.join('\n'))}</textarea>
        <small>One network per line. Every other address is refused, so the resolver is never open to the internet. Default: the private networks, Tailscale (100.64.0.0/10) and IPv6 local addresses.</small></label>
      <button class="small ghost" id="allowdef">Put back the default</button>
    </div>
    <div class="card">
      <h2>Resolver</h2>
      <div class="opt"><div class="txt"><b>IPv6</b><small>Ask name servers over IPv6 and answer IPv6 clients. Automatic: on when the Umbrel has a public IPv6 address (now: ${ipv6 ? 'on' : 'off'}).</small></div>
        <div class="ctl"><select id="ipv6">${[['auto', 'Automatic'], ['on', 'On'], ['off', 'Off']].map(([v, l]) => `<option value="${v}" ${s.ipv6 === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
      <div class="opt"><div class="txt"><b>Cache size</b><small>Small: 48 MB, medium: 192 MB, large: 384 MB of memory at most.</small></div>
        <div class="ctl"><select id="cache">${['small', 'medium', 'large'].map((v) => `<option value="${v}" ${s.cache === v ? 'selected' : ''}>${v[0].toUpperCase() + v.slice(1)}</option>`).join('')}</select></div></div>
      <div class="opt"><div class="txt"><b>Refresh popular names early</b><small>Looks up names again shortly before they expire from the cache, so they stay fast.</small></div><div class="ctl">${switchHtml('prefetch', s.prefetch)}</div></div>
      <div class="opt"><div class="txt"><b>Answer from an expired cache entry if needed</b><small>When a fresh lookup takes longer than 1.8 s, the old answer is used and refreshed in the background.</small></div><div class="ctl">${switchHtml('expired', s.serveExpired)}</div></div>
      <div class="opt"><div class="txt"><b>DNS rebinding protection</b><small>Names from the internet may not point to addresses in your home network. A trick some websites use to reach devices like your router.</small></div><div class="ctl">${switchHtml('rebind', s.rebindProtection)}</div></div>
      <label class="f"><span>Domains that may point into the home network</span>
        <textarea id="rebex" spellcheck="false" placeholder="for example plex.direct">${esc(s.rebindExceptions.join('\n'))}</textarea>
        <small>Needed for a few services that do this on purpose, such as <code>plex.direct</code>.</small></label>
      <div class="opt"><div class="txt"><b>Log every query</b><small>Shows which device asked for which name on the Log page. Off by default for privacy; the log grows fast.</small></div><div class="ctl">${switchHtml('qlog', s.queryLog)}</div></div>
    </div>
    <div class="savebar"><span class="muted small">Changing the listening addresses restarts the resolver (the cache starts empty); the rest keeps the cache.</span><button class="primary" id="save">Save</button></div>
    <div class="card">
      <h2>Backup</h2>
      <p class="muted small">All settings, your own lists and the addresses of the lists from the internet, in one file. Restoring replaces the current settings; lists from the internet are downloaded again.</p>
      <div class="row"><button id="backup">Download backup</button>
        <label class="btnlike">Restore from a file …<input type="file" id="restore" accept=".json,application/json"></label></div>
    </div>
    <div class="card">
      <h2>Reset</h2>
      <p class="muted small">Puts every setting back to its default and turns off blocking. Your blocklists stay in the list, switched off.</p>
      <button class="danger" id="reset">Reset all settings</button>
    </div>`;
  const syncPick = () => { const manual = $('#lmode').value === 'manual'; $$('#lpick input').forEach((c) => { c.disabled = !manual; }); };
  $('#lmode').onchange = syncPick;
  syncPick();
  $('#allowdef').onclick = () => { $('#allow').value = defaults.allow.join('\n'); };
  $('#save').onclick = (e) => act(e.target, async () => {
    const r = await api('PUT', '/api/settings', {
      listen: { mode: $('#lmode').value, addresses: $$('#lpick input:checked').map((c) => c.dataset.ip) },
      allow: $('#allow').value,
      ipv6: $('#ipv6').value,
      cache: $('#cache').value,
      prefetch: $('#prefetch').checked,
      serveExpired: $('#expired').checked,
      rebindProtection: $('#rebind').checked,
      rebindExceptions: $('#rebex').value,
      queryLog: $('#qlog').checked,
    });
    toast(r.applied && r.applied.how === 'restarted' ? 'Saved. The resolver restarted.' : r.applied && r.applied.changed ? 'Saved and applied.' : 'Saved. Nothing changed.');
    await settingsPage();
  }, 'Applying …');
  $('#backup').onclick = (e) => act(e.target, async () => {
    const data = await api('GET', '/api/backup');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = `home-resolver-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }, 'Preparing …');
  $('#restore').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    let data;
    try { data = JSON.parse(await f.text()); } catch { toast('This file is not a backup (not JSON).', true); return; }
    if (!confirm(`Replace all settings and your own lists with the backup from ${data.exportedAt ? new Date(data.exportedAt).toLocaleString() : 'this file'}?`)) { e.target.value = ''; return; }
    try {
      const r = await api('POST', '/api/restore', data);
      toast(`Backup restored.${r.downloading ? ` ${r.downloading} list(s) are being downloaded.` : ''}`);
      await settingsPage();
    } catch (err) { toast(err.message, true); e.target.value = ''; }
  };
  $('#reset').onclick = (e) => {
    if (!confirm('Reset all settings to their defaults?')) return;
    act(e.target, async () => { await api('POST', '/api/reset'); toast('Settings reset.'); await settingsPage(); }, 'Resetting …');
  };
}

/* ---------------------------------------------------------------- activity */

async function activityPage() {
  const draw = async () => {
    const [a, lg] = await Promise.all([api('GET', '/api/activity'), api('GET', '/api/log')]);
    const nm = (ip) => (a.names[ip] ? `${esc(a.names[ip])} <span class="muted">${esc(ip)}</span>` : esc(ip));
    const s = a.summary;
    const top = (title, rows, label) => `<div class="card"><h2>${title}</h2>
      ${rows.length ? `<table class="t"><tbody>${rows.map((r) => `<tr><td class="mono">${label(r.key)}</td><td class="num">${fmt(r.count)}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">Nothing yet.</p>'}</div>`;
    const lines = lg.log.split('\n').slice(-400).map((l) => {
      const cls = /fatal|error:/.test(l) ? 'l-err' : /warning:/.test(l) ? 'l-warn' : '';
      return cls ? `<span class="${cls}">${esc(l)}</span>` : esc(l);
    }).join('\n');
    $('#main').innerHTML = `
      <div class="head"><div><h1>Activity</h1><p class="sub">Which device asked for which name, and what was blocked. Read from the query log, which keeps the last few MB.</p></div><button id="ref">Refresh</button></div>
      ${a.queryLog ? '' : `<div class="notice info row"><span class="grow">The query log is off, so there is nothing to show. It records every lookup with the device's address; turn it on only if that is fine for everyone on your network.</span><button class="small" id="qlon">Turn on query log</button></div>`}
      ${a.queryLog || s.total ? `
      <div class="grid">
        <div class="card kv"><div class="k">Queries in the log</div><div class="v">${fmt(s.total)}</div><div class="s">${s.since ? `since ${esc(s.since)}` : ''}</div></div>
        <div class="card kv"><div class="k">Blocked</div><div class="v">${fmt(s.blocked)}</div><div class="s">${s.total ? pct(s.blocked / s.total) : '–'} of the queries</div></div>
        <div class="card kv"><div class="k">Devices</div><div class="v">${fmt(s.topClients.length)}${s.topClients.length >= 10 ? '+' : ''}</div><div class="s">that asked</div></div>
      </div>
      <div class="grid">
        ${top('Most asked', s.topDomains, esc)}
        ${top('Most blocked', s.topBlocked, esc)}
        ${top('Devices', s.topClients, nm)}
      </div>
      <div class="card"><h2>Recent queries</h2>
        ${a.queries.length ? `<table class="t"><thead><tr><th>Time</th><th>Device</th><th>Name</th><th>Type</th><th></th></tr></thead><tbody>
          ${a.queries.map((q) => `<tr><td class="small muted">${esc(q.time)}</td><td class="small">${nm(q.client)}</td><td class="mono">${esc(q.name)}</td><td>${esc(q.type)}</td>
            <td>${q.blocked ? `<span class="chip err" title="${esc(q.zone)}">blocked</span>` : ''}</td></tr>`).join('')}</tbody></table>`
    : '<p class="empty">No queries logged yet.</p>'}</div>` : ''}
      <details class="card tbl"><summary>Unbound's own log</summary>
        <pre class="term spaced-s" id="term">${lines || '<span class="l-dim">The log is empty.</span>'}</pre></details>`;
    $('#ref').onclick = (e) => act(e.target, draw);
    if ($('#qlon')) $('#qlon').onclick = (e) => act(e.target, async () => { await api('PUT', '/api/settings', { queryLog: true }); toast('Query log is on.'); await draw(); }, 'Turning on …');
  };
  await draw();
}

const VIEWS = { overview, test: testPage, blocking: blockingPage, names: namesPage, activity: activityPage, settings: settingsPage };
