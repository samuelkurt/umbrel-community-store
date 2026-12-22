'use strict';
/* Dashboard, query log, connecting devices */

const KIND = { lan: 'Home network', ula: 'IPv6, stays the same', link: 'IPv6, stays the same', global: 'IPv6, public: changes with your provider', tailscale: 'Tailscale' };
const clientHtml = (ip, name) => `<a href="#log?client=${encodeURIComponent(ip)}" title="${esc(ip)}">${name ? esc(name) : `<span class="mono">${esc(ip)}</span>`}</a>`;
const domainHtml = (d, extra = '') => `<a class="mono" href="#log?domain=${encodeURIComponent(d)}${extra}">${esc(d)}</a>`;

function pauseControls(b) {
  if (!b.enabled) return '<button id="resume">Turn blocking on</button>';
  if (!b.active) return `<span>${b.pausedUntil === 'forever' ? 'Blocking is off' : `Blocking is paused until ${esc(time(b.pausedUntil))}`}</span><button id="resume">Block again</button>`;
  return `<select id="pausefor" aria-label="Pause blocking for">${options([[5, '5 minutes'], [30, '30 minutes'], [60, '1 hour'], [240, '4 hours'], ['forever', 'until I turn it on']], 5)}</select><button id="pause">Pause blocking</button>`;
}
function wirePause(redraw) {
  const go = (minutes, text) => (e) => act(e.target, async () => { await save('POST', 'pause', { minutes }, text); await redraw(); });
  if ($('#pause')) $('#pause').onclick = (e) => { const v = $('#pausefor').value; go(v === 'forever' ? v : Number(v), 'Blocking is paused.')(e); };
  if ($('#resume')) $('#resume').onclick = go(0, 'Blocking is on.');
}

VIEWS.home = async (q) => {
  let hours = Number(q.hours) || 24;
  const draw = async () => {
    const [st, d] = await Promise.all([loadState(), api('GET', `dashboard?hours=${hours}`).catch((e) => ({ error: e.message }))]);
    const up = st.unbound.running;
    const listening = st.listeners.plain.filter((l) => l.address !== '127.0.0.1');
    const okPorts = listening.some((l) => l.ok);
    const main = mainAddress(st);
    const s = d.summary;
    const problems = [...st.notices.filter((n) => ['PORT', 'UNBOUND', 'REFUSED_CLIENT', 'DISK', 'DATABASE_WRITE', 'DHCP', 'ERROR'].includes(n.code)).map((n) => n.text), ...st.listErrors.map((l) => `The list "${l.name}" could not be updated: ${l.error}`)];
    const names = new Map((d.top ? d.top.clients : []).map((c) => [c.key, c.name]));
    const buckets = d.clients ? Math.ceil((d.to - d.from) / d.bucket) : 0; const per = Math.max(1, Math.ceil(buckets / 40));
    const lines = d.clients ? d.clients.clients.map((c) => { const p = Array(Math.ceil(buckets / per)).fill(0); for (const r of d.clients.rows) if (r.client === c) { const i = Math.floor((r.t - Math.floor(d.from / d.bucket) * d.bucket) / d.bucket / per); if (i >= 0 && i < p.length) p[i] += r.n; } return { c, p, n: p.reduce((a, b) => a + b, 0) }; }) : [];
    const peak = Math.max(1, ...lines.flatMap((l) => l.p));
    const tag = { list: 'list', rule: 'rule', service: 'service' };
    $('#main').innerHTML = `
      <div class="banner ${up && okPorts ? 'online' : 'offline'}">
        <div class="info"><div class="st">${okPorts ? (up ? 'Running' : 'Running without Unbound') : 'Not reachable for your devices'}</div>
          <div class="pl">${st.upstream === 'recursive' ? 'Asks the root name servers itself' : 'Forwards to your DNS servers'} · ${fmt(st.size.block)} names on block lists · up ${duration((st.now - st.started) / 1000)}</div></div>
        <div class="btns">${pauseControls(st.blocking)}</div>
      </div>
      ${problems.slice(0, 4).map((p) => `<div class="notice err">${esc(p)} <a href="#check">Check-up</a></div>`).join('')}
      ${st.size.block || !st.blocking.enabled ? '' : '<div class="notice info">Nothing is blocked yet. <a href="#lists">Add a list</a>, or import your <a href="#settings">Pi-hole settings</a>.</div>'}
      <div class="card strip">
        <div><span class="muted small">Your DNS server</span>${main ? `<div class="dnsrow big"><code>${esc(main.address)}</code><button class="small" data-copy="${esc(main.address)}">Copy</button></div>` : '<p>No network address found yet.</p>'}</div>
        <div class="grow small muted">Enter this address as DNS server in your router, then every device uses it.</div>
        <a class="btnlike" href="#connect">Connect devices</a>
      </div>
      <div class="head tight"><h2>${hours === 24 ? 'Last 24 hours' : `Last ${hours / 24} days`}</h2>
        <div class="seg" role="group" aria-label="Period">${[[24, '24 h'], [168, '7 days'], [720, '30 days']].map(([h, l]) => `<button class="${h === hours ? 'on' : ''}" data-h="${h}" aria-pressed="${h === hours}">${l}</button>`).join('')}</div></div>
      ${d.error ? `<div class="notice info">${esc(d.error)}</div>` : `
      <div class="grid tiles">
        <a class="card kv" href="#log"><div class="k">Queries</div><div class="v">${fmt(s.total)}</div><div class="s">${plural(s.clients, 'device')}, ${plural(s.domains, 'name')}</div></a>
        <a class="card kv" href="#log?status=blocked"><div class="k">Blocked</div><div class="v">${pct(s.total ? s.blocked / s.total : null)}</div><div class="s">${fmt(s.blocked)} queries</div></a>
        <a class="card kv" href="#log?status=cached"><div class="k">From the cache</div><div class="v">${pct(s.total ? s.cached / s.total : null)}</div><div class="s">answered without asking the internet</div></a>
        <a class="card kv" href="#log?status=forwarded"><div class="k">Lookup time</div><div class="v">${msText(s.avgMs)}</div><div class="s">average when not cached</div></a>
      </div>
      <div class="card"><h2>Queries</h2><div class="chart" id="chart"></div></div>
      <div class="cols">
        <div class="card"><h2>Most asked</h2>${ranking(d.top.domains.map((r) => ({ html: domainHtml(r.key, '&status=allowed'), n: r.n })))}</div>
        <div class="card"><h2>Most blocked</h2>${ranking(d.top.blocked.map((r) => ({ html: domainHtml(r.key, '&status=blocked'), n: r.n, cls: 'blk' })), 'Nothing was blocked.')}</div>
        <div class="card"><h2>Devices</h2>${lines.length ? `<table class="t devs"><tbody>${lines.map((l) => `<tr><td>${clientHtml(l.c, names.get(l.c))}</td><td>${spark(l.p, peak)}</td><td class="num">${fmt(l.n)}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">No device has asked yet.</p>'}</div>
        <div class="card"><h2>Devices, most blocked</h2>${ranking(d.top.blockedClients.map((r) => ({ html: clientHtml(r.key, r.name), n: r.n, cls: 'blk' })), 'Nothing was blocked.')}</div>
        <div class="card"><h2>Blocked by</h2>${ranking(d.top.by.map((r) => ({ html: `<a href="#log?status=blocked&via=${encodeURIComponent(r.key)}">${esc(r.key)}</a>`, n: r.n, cls: 'blk' })), 'Nothing was blocked.')}</div>
        <div class="card"><h2>Answered by</h2>${ranking([...d.top.via.map((r) => ({ html: `<a href="#log?via=${encodeURIComponent(r.key)}">${esc(r.key === 'Recursive' ? 'Looked up from the root servers' : r.key)}</a>`, n: r.n })), ...(s.cached ? [{ html: '<a href="#log?status=cached">Cache</a>', n: s.cached }] : []), ...(s.byStatus.local ? [{ html: '<a href="#log?status=local">Local names</a>', n: s.byStatus.local }] : [])].sort((a, b) => b.n - a.n))}</div>
        <div class="card"><h2>Record types</h2>${ranking(d.top.types.map((r) => ({ html: `<a href="#log?type=${esc(r.key)}">${esc(r.key)}</a>`, n: r.n })))}</div>
        <div class="card kvlist"><h2>Details</h2><dl><dt>DNSSEC verified</dt><dd>${fmt(s.secure)}</dd><dt>Refused as forged</dt><dd>${fmt(s.bogus)}</dd><dt>Failed</dt><dd>${fmt(s.byStatus.failed || 0)}</dd><dt>Names in the cache</dt><dd>${fmt(st.cache.size)} and ${fmt(st.unbound.cached ? st.unbound.cached.records : 0)} records in Unbound</dd><dt>Query log</dt><dd>${st.database ? `${fmt(st.database.n)} queries${st.database.file ? `, ${bytes(st.database.bytes)}` : ', in memory only'}` : '–'}</dd></dl></div>
      </div>`}`;
    if (!d.error) queryChart($('#chart'), d);
    wireCopy(); wirePause(draw);
    $$('[data-h]').forEach((b) => { b.onclick = () => { hours = Number(b.dataset.h); draw(); }; });
    every(hours === 24 ? 15 : 120, () => { if (!$('.tip:not([hidden])') && !$('details[open]') && document.activeElement !== $('#pausefor')) draw().catch(() => {}); });
  };
  await draw();
};

/* ---------------------------------------------------------------- query log */

VIEWS.log = async (q) => {
  const f = { client: q.client || '', domain: q.domain || '', status: q.status || '', type: q.type || '', via: q.via || '', range: q.range || '' };
  let rows = []; let live = false; let statuses = [];
  const devices = await api('GET', 'dashboard?hours=24').then((d) => d.top.clients, () => []);
  const p = S.privacy;
  $('#main').innerHTML = `
    ${head('Query log', p.level >= 3 ? 'Privacy is set to "numbers only", so there are no single queries to show.' : `Every lookup, ${p.database ? `kept for ${plural(p.days, 'day')}` : 'kept in memory for a day'}. <a href="#settings">Privacy settings</a>`, `<label class="row small"><span>Live</span>${switchHtml('live', false, 'Live')}</label>`)}
    <form id="f" class="card filters">
      <label>Name<input type="search" name="domain" value="${esc(f.domain)}" placeholder="part of a name, * allowed"></label>
      <label>Device<input type="search" name="client" value="${esc(f.client)}" list="devs" placeholder="address or name"><datalist id="devs">${devices.map((d) => `<option value="${esc(d.key)}">${esc(d.name || d.key)}</option>`).join('')}</datalist></label>
      <label>Result<select name="status"></select></label>
      <label>Type<select name="type">${options([['', 'All'], ...['A', 'AAAA', 'HTTPS', 'PTR', 'TXT', 'MX', 'SRV', 'CNAME', 'NS', 'SOA', 'SVCB', 'DS', 'DNSKEY'].map((t) => [t, t])], f.type)}</select></label>
      <label>Period<select name="range">${options([['', 'Everything'], ['1', 'Last hour'], ['24', 'Last 24 hours'], ['168', 'Last 7 days'], ['720', 'Last 30 days']], f.range)}</select></label>
      ${f.via ? `<label>Answered or blocked by<input name="via" value="${esc(f.via)}" readonly></label>` : ''}
      <button type="button" id="clearf">Reset</button>
    </form>
    <div class="card flush"><table class="t log"><thead><tr><th>Time</th><th>Device</th><th>Name</th><th>Type</th><th>Result</th><th class="num">Time taken</th></tr></thead><tbody id="rows"></tbody></table>
      <div class="more"><button id="more" hidden>Older queries</button><p class="empty" id="none" hidden></p></div></div>`;
  const query = (extra = {}) => {
    const u = new URLSearchParams();
    for (const k of ['client', 'domain', 'status', 'type', 'via']) if (f[k]) u.set(k, f[k]);
    if (f.range) u.set('from', Date.now() - Number(f.range) * 3600e3);
    for (const [k, v] of Object.entries(extra)) u.set(k, v);
    return u;
  };
  const today = new Date().toDateString();
  const when = (t) => `${new Date(t).toDateString() === today ? '' : `${day(t)}, `}${new Date(t).toLocaleTimeString()}`;
  const line = (r) => `<tr data-id="${r.id}" class="${r.blocked ? 'b' : ''}" tabindex="0"><td class="small muted nowrap">${when(r.ts)}</td><td class="small">${r.clientName ? `<span title="${esc(r.client)}">${esc(r.clientName)}</span>` : `<span class="mono">${esc(r.client)}</span>`}</td><td class="mono">${esc(r.domain)}</td><td class="small">${esc(r.type)}</td>
    <td><span class="chip ${r.blocked ? 'err' : r.status === 'failed' || r.status === 'ratelimit' ? 'warn' : r.status === 'forwarded' ? 'ok' : ''}">${esc(r.label)}</span>${r.via && r.blocked ? ` <span class="small muted">${esc(r.via)}</span>` : ''}</td><td class="num small">${msText(r.ms)}</td></tr>`;
  const load = async (older) => {
    const r = await api('GET', `queries?${query({ limit: 100, ...(older && rows.length ? { before: rows[rows.length - 1].id } : {}) })}`);
    if (!statuses.length) { statuses = r.statuses; $('#f [name=status]').innerHTML = options([['', 'All'], ['blocked', 'Blocked (all)'], ['allowed', 'Not blocked'], ['cached', 'From the cache (all)'], ...statuses.map((s) => [s.key, s.label])], f.status); }
    rows = older ? [...rows, ...r.rows] : r.rows;
    if (older) $('#rows').insertAdjacentHTML('beforeend', r.rows.map(line).join('')); else $('#rows').innerHTML = rows.map(line).join('');
    $('#more').hidden = r.rows.length < 100;
    $('#none').hidden = rows.length > 0;
    $('#none').textContent = Object.values(f).some(Boolean) ? 'No query matches.' : 'No query has been logged yet. Connect a device first.';
  };
  const detail = (tr) => {
    const open = tr.nextElementSibling && tr.nextElementSibling.classList.contains('detail');
    $$('.detail').forEach((x) => x.remove());
    if (open) return;
    const r = rows.find((x) => x.id === Number(tr.dataset.id));
    const hidden = r.domain === 'hidden';
    const d = document.createElement('tr');
    d.className = 'detail';
    d.innerHTML = `<td colspan="6"><dl class="pairs">
      <dt>Result</dt><dd>${esc(r.label)}${r.via ? `: ${esc(r.via)}` : ''}${r.ref ? ` (<code>${esc(r.ref)}</code>)` : ''}</dd>
      ${r.rcode ? `<dt>Answer code</dt><dd>${esc(r.rcode)}</dd>` : ''}${r.dnssec !== null ? `<dt>DNSSEC</dt><dd>${['not signed', 'verified', 'forged or broken, refused'][r.dnssec]}</dd>` : ''}
      <dt>Device</dt><dd>${esc(r.client)}${r.clientName ? ` (${esc(r.clientName)})` : ''}</dd></dl>
      ${hidden ? '' : `<div class="row"><button class="small" data-q="${r.blocked ? 'allow' : 'deny'}">${r.blocked ? 'Always allow' : 'Always block'} this name</button><button class="small" data-q="${r.blocked ? 'allow' : 'deny'}" data-w="1">… and everything below it</button>
        <a class="btnlike small" href="#tools?name=${encodeURIComponent(r.domain)}&client=${encodeURIComponent(r.client)}">Why?</a><a class="btnlike small" href="#log?domain=${encodeURIComponent(r.domain)}">All queries for it</a><a class="btnlike small" href="#log?client=${encodeURIComponent(r.client)}">All from this device</a></div>`}</td>`;
    tr.after(d);
    $$('[data-q]', d).forEach((b) => { b.onclick = () => act(b, () => save('POST', 'quick', { name: r.domain, client: r.client, kind: b.dataset.q, wildcard: !!b.dataset.w, comment: 'from the query log' }, `${r.domain} is ${b.dataset.q === 'allow' ? 'allowed' : 'blocked'} now.`)); });
  };
  $('#rows').onclick = (e) => { const tr = e.target.closest('tr[data-id]'); if (tr && !e.target.closest('a')) detail(tr); };
  $('#rows').onkeydown = (e) => { if (e.key === 'Enter' && e.target.matches('tr[data-id]')) detail(e.target); };
  let timer;
  const changed = () => { for (const el of $$('#f [name]')) f[el.name] = el.value.trim(); history.replaceState(null, '', `#log${Object.values(f).some(Boolean) ? `?${new URLSearchParams(Object.entries(f).filter(([, v]) => v))}` : ''}`); load().catch((e) => toast(e.message, true)); };
  $('#f').oninput = () => { clearTimeout(timer); timer = setTimeout(changed, 300); };
  $('#f').onsubmit = (e) => { e.preventDefault(); changed(); };
  $('#clearf').onclick = () => { if (location.hash === '#log') route(); else location.hash = '#log'; };
  $('#more').onclick = (e) => act(e.target, () => load(true));
  $('#live').onchange = (e) => { live = e.target.checked; if (live) { load(); every(2, () => { if (!$('.detail')) load().catch(() => {}); }); } else clearInterval(refresher); };
  await load();
};

/* ---------------------------------------------------------------- connecting devices */

VIEWS.connect = async () => {
  const st = await loadState();
  const by = (k) => st.using.filter((a) => a.kind === k);
  const main = mainAddress(st);
  const ip = main ? main.address : 'the Umbrel\'s address';
  const v6 = by('ula')[0] || by('link')[0] || null;
  const ts = by('tailscale').find((a) => a.family === 4) || by('tailscale')[0];
  const e = S.encrypted; const enc = META.tls && e.hostname && (e.dot || e.doh);
  const c = (t) => `<code>${esc(t)}</code>`;
  const row = (a) => { const l = st.listeners.plain.find((x) => x.address === a.address); return `<div class="dnsrow${a === main ? ' big' : ''}"><code>${esc(a.address)}</code><button class="small" data-copy="${esc(a.address)}">Copy</button><span class="muted small">${esc(KIND[a.kind])} · ${esc(a.iface)}${l && !l.ok ? ` · <b class="err-text">${esc(l.udp || l.tcp)}</b>` : ''}</span></div>`; };
  const guide = (title, html, open) => `<details class="guide"${open ? ' open' : ''}><summary>${title}</summary>${html}</details>`;
  const steps = (...l) => `<ol class="steps small">${l.filter(Boolean).map((x) => `<li>${x}</li>`).join('')}</ol>`;
  $('#main').innerHTML = `
    ${head('Connect devices', 'Enter one of these addresses as DNS server: in the router for every device at once, or on a single device.')}
    <div class="card dns"><h2>Your DNS server</h2>
      ${st.using.length ? st.using.map(row).join('') : '<p class="notice warn">No network address found yet.</p>'}
      <div class="row spaced"><button id="devcheck" class="primary">Is this device using it?</button><span id="devres" class="small" aria-live="polite"></span></div></div>
    <div class="card"><h2>How to</h2>
      ${guide('Router: every device at once (recommended)', `${steps(
    `Give the Umbrel a fixed address in the router, so ${c(ip)} does not change.`,
    `Open the DHCP or home network settings and set the DNS server that devices are given to ${c(ip)}. Enter it as the <b>only</b> one: with a second server, devices use both and part of the lookups go past your lists.`,
    `FRITZ!Box: Home Network → Network → Network Settings → Additional Settings → IPv4 Settings: <i>Local DNS server</i> ${c(ip)}.`,
    v6 ? `<b>IPv6 matters:</b> most routers also announce themselves as DNS server over IPv6, and phones prefer that. Enter ${c(v6.address)} there (FRITZ!Box: IPv6 Settings → <i>Local DNSv6 server</i>). This address stays the same, unlike the public one.` : 'If your router announces itself as DNS server over IPv6, turn that off there. Otherwise devices ask the router instead.',
    'Devices take over the change when they reconnect: turn Wi-Fi off and on, then press the button above.')}
        <p class="small muted">Set it where the router tells <i>devices</i> which DNS server to use, not as the router's own internet DNS server. Otherwise every device looks like the router, and the router itself cannot look up names while the app is updating.</p>
        <p class="small muted">Your router cannot change the DNS server for devices? Then let this app give out the addresses: <a href="#dhcp">DHCP</a>.</p>`, true)}
      ${guide('Windows 11', steps('Settings → Network &amp; internet → Wi-Fi or Ethernet → Hardware properties.', `DNS server assignment → Edit → Manual → IPv4 on → Preferred DNS ${c(ip)} → Save.`))}
      ${guide('macOS', steps('System Settings → Wi-Fi (or Network) → Details… next to your network → DNS.', `Remove the other servers with −, add ${c(ip)} with +, then OK.`))}
      ${guide('iPhone and iPad', steps('Settings → Wi-Fi → ⓘ next to your network → Configure DNS → Manual.', `Delete the other servers, add ${c(ip)}, Save. This counts for this Wi-Fi network.`))}
      ${guide('Android', steps('Settings → Network → Private DNS: <b>Off</b> or <b>Automatic</b>.', 'Android changes the DNS server of a Wi-Fi network only together with a fixed address, so the router setting is easier.', enc && e.dot ? `Or everywhere, encrypted: Private DNS provider host name ${c(e.hostname)}. The phone has to reach this name.` : ''))}
      ${guide('Linux', steps(`NetworkManager: ${c(`nmcli con mod "<connection>" ipv4.dns ${ip} ipv4.ignore-auto-dns yes`)}, then reconnect.`, `Or in the desktop's network settings: IPv4 → DNS ${c(ip)}, automatic off.`))}
      ${ts ? guide('Tailscale: also when you are away', steps(`Tailscale admin console → DNS → Nameservers → Add nameserver → Custom: ${c(ts.address)}.`, 'Turn on <i>Override local DNS</i>. Every device in your tailnet then uses it, also on mobile data.')) : ''}
      ${enc ? guide('Encrypted (DNS over HTTPS or TLS)', `<p class="small">For devices and browsers that can reach ${c(e.hostname)}:</p><ul class="small">${e.doh ? `<li>HTTPS: ${c(`https://${e.hostname}:${e.dohPort}/dns-query`)} (Firefox, Chrome, Windows)</li>` : ''}${e.dot ? `<li>TLS: ${c(e.hostname)}, port ${e.dotPort} (Android)</li>` : ''}</ul><p class="small">iPhone, iPad, Mac: ${e.doh ? '<a href="profile.mobileconfig?proto=doh">profile for HTTPS</a>' : ''} ${e.dot && e.dotPort === 853 ? '<a href="profile.mobileconfig?proto=dot">profile for TLS</a>' : ''}</p>`) : guide('Encrypted (DNS over HTTPS or TLS)', '<p class="small">Needs a certificate; see <a href="#settings">Settings</a>, Encrypted DNS. At home you do not need it.</p>')}
      ${guide('A browser still shows ads or does not find local names', '<p class="small">Chrome and Edge (<i>Use secure DNS</i>) and Firefox (<i>DNS over HTTPS</i>) can ask a server of their own. Set them to the system default or off. The same goes for VPN apps.</p>')}
    </div>`;
  wireCopy();
  $('#devcheck').onclick = (ev) => act(ev.target, async () => {
    const out = $('#devres'); out.className = 'small'; out.textContent = '';
    const { token, zone } = await api('POST', 'device-check');
    new Image().src = `${location.protocol}//${token}.${zone}/check.png`; // never loads; what counts is that the name is looked up
    let r = {};
    for (let i = 0; i < 10 && !r.ip; i++) { await new Promise((res) => setTimeout(res, 600)); r = await api('GET', `device-check?token=${token}`); }
    if (r.ip) { out.className = 'small ok-text'; out.textContent = `✓ Yes. Its lookups arrive from ${r.name ? `${r.name} (${r.ip})` : r.ip}.${r.browser && r.browser !== r.ip && !r.ip.includes(':') ? ' That is not this device\'s own address, so probably your router passes them on.' : ''}`; } else {
      out.className = 'small err-text';
      const refused = (await loadState()).notices.find((n) => n.code === 'REFUSED_CLIENT' && Date.now() - n.last < 20000);
      out.textContent = refused ? `✗ It asked, but was refused: ${refused.text}` : '✗ No lookup from this device arrived. Reconnect it to the network, and check the router and "secure DNS" in this browser.';
    }
  }, 'Checking …');
};
