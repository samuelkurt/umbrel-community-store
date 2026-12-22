'use strict';
/* Tools, check-up, settings */

const RTYPES = ['A', 'AAAA', 'HTTPS', 'CNAME', 'MX', 'TXT', 'NS', 'SOA', 'PTR', 'SRV', 'CAA', 'DS', 'DNSKEY'];
const KINDS = { rule: 'your rule', regex: 'your regex', service: 'blocked service', list: 'list' };

VIEWS.tools = async (q) => {
  const net = await api('GET', 'network').catch(() => ({ devices: [] }));
  const devs = net.devices.filter((d) => d.ips.length);
  $('#main').innerHTML = `
    ${head('Tools', 'Test a name the way a device would get it, and see why it is blocked or not.')}
    <div class="card"><form id="t" class="row"><input type="text" name="name" class="grow" value="${esc(q.name || '')}" required placeholder="example.com, a web address, or an IP address" spellcheck="false" autocomplete="off"><select name="type" aria-label="Record type">${options(RTYPES.map((t) => [t, t]), 'A')}</select>
      <select name="client" aria-label="As which device"><option value="127.0.0.1">as any device</option>${devs.map((d) => { const ip = d.ips.includes(q.client) ? q.client : d.ips.find((x) => !x.includes(':')) || d.ips[0]; return `<option value="${esc(ip)}" ${d.ips.includes(q.client) ? 'selected' : ''}>as ${esc(d.name || ip)}</option>`; }).join('')}${q.client && !devs.some((d) => d.ips.includes(q.client)) ? `<option value="${esc(q.client)}" selected>as ${esc(q.client)}</option>` : ''}</select><button class="primary">Test</button></form><div id="res" aria-live="polite"></div></div>
    <div class="card"><h2>Devices on your network</h2><p class="small muted">Everything the Umbrel has seen. "Does not ask" means the device uses another DNS server, or is asleep.</p><div id="devs"></div></div>
    <div class="card"><h2>Cache</h2><p class="small muted">After you changed a name on the internet, devices may still get the old address for a while.</p><button id="flush">Empty the cache</button></div>`;
  const run = () => act($('#t .primary'), async () => {
    const f = Object.fromEntries(new FormData($('#t')));
    const r = await api('POST', 'test', f);
    const x = r.explain; const blocked = ['list', 'rule', 'regex', 'service', 'schedule', 'special', 'cname', 'upstream'].includes(r.status);
    const WHAT = { cache: 'from the cache', stale: 'from the cache (expired)', local: `local${r.via ? ` (${r.via})` : ''}`, forwarded: `looked up${r.via ? ` (${r.via === 'Recursive' ? 'from the root servers' : r.via})` : ''}`, failed: 'lookup failed' };
    const deny = x.reasons.filter((y) => y.kind === 'deny'); const allow = x.reasons.filter((y) => y.kind === 'allow');
    const why = (y) => `<li><b>${esc(y.label)}</b> <span class="muted">(${KINDS[y.source]})</span>${y.rule && y.rule !== y.label ? `: <code>${esc(y.rule)}</code>` : ''}</li>`;
    const a = r.answer ? r.answer.answer.filter((y) => y.type !== 'RRSIG') : [];
    $('#res').innerHTML = `<div class="flags"><span class="chip ${blocked ? 'err' : r.error || r.status === 'failed' ? 'warn' : 'ok'}">${blocked ? 'blocked' : r.error ? 'failed' : 'answered'}</span>
        ${r.answer ? `<span class="chip">${esc(r.answer.rcode)}</span>` : ''}<span class="chip">${blocked ? `${esc({ schedule: 'schedule', special: 'special name', cname: 'hidden behind another name', upstream: 'by the DNS server asked' }[r.status] || KINDS[r.status])}${r.via ? `: ${esc(r.via)}` : ''}` : esc(r.error || WHAT[r.status] || r.status)}</span>
        ${r.dnssec === 1 ? '<span class="chip ok">DNSSEC verified</span>' : r.dnssec === 2 ? '<span class="chip err">DNSSEC: forged or broken</span>' : ''}<span class="chip">${msText(r.ms)}</span></div>
      <p class="small muted">${esc(x.client.name || (x.client.ip === '127.0.0.1' ? 'Any device' : x.client.ip))}, group ${esc(x.client.groups.join(', ') || 'none')}${x.active ? '' : ' · blocking is off or paused right now'}${x.auto ? ' · on the automatic list' : ''}${x.zone ? ` · asked at ${esc(x.zone)}` : ''}${x.safeSearch ? ` · safe search: ${esc(x.safeSearch)}` : ''}${x.offline ? ` · offline ${esc(x.offline)}` : ''}</p>
      ${r.ref && r.status === 'cname' ? `<p class="small">It leads to <code>${esc(r.ref)}</code>, which is blocked.</p>` : ''}
      ${allow.length || deny.length ? `<div class="notice ${allow.length ? 'ok' : 'err'} small">${allow.length ? `<div>Allowed by</div><ul>${allow.map(why).join('')}</ul>` : ''}${deny.length ? `<div>${allow.length ? 'Would be blocked' : 'Blocked'} by</div><ul>${deny.map(why).join('')}</ul>` : ''}</div>` : ''}
      ${a.length ? `<table class="t"><thead><tr><th>Name</th><th>Type</th><th class="num">Seconds left</th><th>Answer</th></tr></thead><tbody>${a.map((y) => `<tr><td class="mono">${esc(y.name)}</td><td>${esc(y.type)}</td><td class="num">${fmt(y.ttl)}</td><td class="mono wrap">${esc(y.data)}</td></tr>`).join('')}</tbody></table>` : r.answer && r.answer.rcode === 'NOERROR' ? '<p class="empty">The name exists, but has no record of this type.</p>' : r.answer && r.answer.rcode === 'NXDOMAIN' && !blocked ? '<p class="empty">This name does not exist.</p>' : ''}
      ${r.answer && r.answer.ede.length ? `<p class="small muted">${r.answer.ede.map((e) => `Note from the resolver: ${esc(e.text || `code ${e.code}`)}`).join('<br>')}</p>` : ''}
      <div class="row spaced-s">${blocked || deny.length ? `<button class="small" data-k="allow">Always allow ${esc(r.name)}</button><button class="small" data-k="allow" data-w="1">… and everything below</button>` : `<button class="small" data-k="deny">Always block ${esc(r.name)}</button><button class="small" data-k="deny" data-w="1">… and everything below</button>`}<a class="btnlike small" href="#log?domain=${encodeURIComponent(r.name)}">Query log</a></div>`;
    $$('[data-k]', $('#res')).forEach((b) => { b.onclick = () => act(b, async () => { await save('POST', 'quick', { name: r.name, client: x.client.ip, kind: b.dataset.k, wildcard: !!b.dataset.w, comment: 'from Tools' }, b.dataset.k === 'allow' ? 'Allowed.' : 'Blocked.'); run(); }); });
  }, 'Testing …');
  $('#t').onsubmit = (e) => { e.preventDefault(); run(); };
  if (q.name) run();
  $('#flush').onclick = (e) => act(e.target, async () => { const r = await api('POST', 'flush'); toast(`Cache emptied (${plural(r.cleared, 'name')}).`); });
  $('#devs').innerHTML = net.devices.length ? `<table class="t"><thead><tr><th>Device</th><th>Addresses</th><th>Group</th><th>Last query</th><th class="num">Queries</th><th></th></tr></thead><tbody>${net.devices.map((d) => `<tr><td><b>${esc(d.name || '–')}</b>${d.router ? ' <span class="chip">router</span>' : ''}<br><span class="small muted mono">${esc(d.mac || '')}</span></td><td class="mono small wrap">${esc(d.ips.slice(0, 3).join(' '))}${d.ips.length > 3 ? ` <span class="muted">+${d.ips.length - 3}</span>` : ''}</td><td class="small">${esc(groupNames(d.groups))}</td><td class="small">${d.asked ? ago(d.asked) : '<span class="muted">does not ask</span>'}</td><td class="num">${fmt(d.queries)}</td><td class="acts"><a class="btnlike small" href="#groups?add=${encodeURIComponent(d.mac || d.ips[0])}&name=${encodeURIComponent((d.name || '').split('.')[0])}">Assign</a></td></tr>`).join('')}</tbody></table>` : '<p class="empty">Nothing seen yet.</p>';
};

/* ---------------------------------------------------------------- check-up */

VIEWS.check = async () => {
  const st = await loadState();
  const errors = [...st.listErrors.map((l) => ({ text: `The list "${l.name}" could not be updated: ${l.error}`, link: '#lists' })), ...st.notices];
  const y = st.system;
  $('#main').innerHTML = `
    ${head('Check-up', 'Tests everything from the network to DNSSEC, and says what to do when something is wrong.', '<button class="primary" id="run">Run all tests</button>')}
    <div id="tests" aria-live="polite"></div>
    <div class="card"><div class="head tight"><h2>Messages</h2>${st.notices.length ? '<button class="small" id="clear">Clear</button>' : ''}</div>${errors.length ? `<ul class="msgs">${errors.map((n) => `<li><span>${esc(n.text)}${n.link ? ` <a href="${n.link}">Lists</a>` : ''}</span><span class="small muted">${n.last ? `${ago(n.last)}${n.count > 1 ? `, ${fmt(n.count)} times` : ''}` : ''} ${n.id ? `<button class="small ghost" data-n="${esc(n.id)}" aria-label="Dismiss">×</button>` : ''}</span></li>`).join('')}</ul>` : '<p class="empty">Nothing to report.</p>'}</div>
    <div class="card kvlist"><h2>System</h2><dl>
      <dt>Version</dt><dd>Home Resolver ${esc(st.version)}, Unbound ${esc(st.unbound.version || 'not running')}, Node ${esc(y.node)}</dd>
      <dt>Listening</dt><dd>${st.listeners.plain.map((l) => `<code>${esc(l.address)}</code> ${l.ok ? '<span class="ok-text">ok</span>' : `<span class="err-text">${esc(l.udp || l.tcp)}</span>`}`).join('<br>')}${st.listeners.secure.filter((l) => l.address !== '127.0.0.1').map((l) => `<br><code>${esc(l.address)}</code> ${l.kind === 'dot' ? 'TLS' : 'HTTPS'} port ${l.port} ${l.ok ? '<span class="ok-text">ok</span>' : `<span class="err-text">${esc(l.error)}</span>`}`).join('')}</dd>
      <dt>Your networks</dt><dd>${st.subnets.filter((c) => !/^fe80/i.test(c)).map((c) => `<code>${esc(c)}</code>`).join(' ')}</dd><dt>Router</dt><dd>${st.gateway ? `<code>${esc(st.gateway.ip)}</code> on ${esc(st.gateway.iface)}` : 'not found'}</dd>
      <dt>Block lists</dt><dd>${fmt(st.size.block)} names blocked, ${fmt(st.size.allow)} allowed</dd><dt>Cache</dt><dd>${fmt(st.cache.size)} of ${fmt(st.cache.max)} names${st.cache.evicted ? `, ${fmt(st.cache.evicted)} pushed out` : ''}; Unbound: ${st.unbound.cached ? `${fmt(st.unbound.cached.records)} records, ${bytes(st.unbound.cached.bytes)}` : '–'}</dd>
      <dt>Query log</dt><dd>${st.database ? `${fmt(st.database.n)} queries${st.database.first ? ` since ${day(st.database.first)}` : ''}${st.database.file ? `, ${bytes(st.database.bytes)}` : ', in memory'}` : '–'}</dd>
      <dt>Memory</dt><dd>engine ${bytes(st.system.engineMemory)}, Umbrel ${bytes(y.memory.total - y.memory.free)} of ${bytes(y.memory.total)}</dd><dt>Load</dt><dd>${y.load.map((l) => l.toFixed(2)).join(', ')} on ${plural(y.cores, 'core')}${y.temperature ? `, ${y.temperature} °C` : ''}</dd>${y.disk ? `<dt>Storage</dt><dd>${bytes(y.disk.free)} of ${bytes(y.disk.total)} free</dd>` : ''}
      <dt>Running for</dt><dd>${duration((st.now - st.started) / 1000)}, Umbrel ${duration(y.uptime)}</dd><dt>Time here</dt><dd>${new Date(st.now).toLocaleString([], { timeZone: st.timezone })} (${esc(st.timezone)})</dd></dl></div>`;
  $$('[data-n]').forEach((b) => { b.onclick = () => act(b, () => api('POST', 'notices-clear', { id: b.dataset.n }).then(route)); });
  if ($('#clear')) $('#clear').onclick = (e) => act(e.target, () => api('POST', 'notices-clear', {}).then(route));
  $('#run').onclick = (e) => act(e.target, async () => {
    $('#tests').innerHTML = '<div class="card"><p class="muted">Testing … this takes up to half a minute.</p></div>';
    const r = await api('POST', 'selftest').catch((x) => { $('#tests').innerHTML = ''; throw x; });
    const bad = r.tests.filter((t) => !t.ok);
    const report = `Home Resolver ${r.version}, ${new Date(r.at).toISOString()}\n${r.tests.map((t) => `${t.ok ? 'OK  ' : 'FAIL'} ${t.name}${t.detail ? `: ${t.detail}` : ''} (${t.ms} ms)`).join('\n')}\nListening: ${st.listeners.plain.map((l) => `${l.address} ${l.ok ? 'ok' : l.udp || l.tcp}`).join(', ')}\nNetworks: ${st.subnets.filter((c) => !/^fe80/i.test(c)).join(', ')}\nRouter: ${st.gateway ? st.gateway.ip : '-'}  Mode: ${st.upstream}\nMessages: ${st.notices.map((n) => n.text).join(' | ') || '-'}`;
    $('#tests').innerHTML = `<div class="card"><div class="head tight"><h2>${bad.length ? `${plural(bad.length, 'problem')} found` : 'Everything works'}</h2><button class="small" data-copy="${esc(report)}">Copy report</button></div><ul class="tests">${r.tests.map((t) => `<li class="${t.ok ? 'ok' : 'bad'}"><span class="mark" aria-label="${t.ok ? 'passed' : 'failed'}">${t.ok ? '✓' : '✗'}</span><span><b>${esc(t.name)}</b>${t.detail ? `<br><span class="small muted">${esc(t.detail)}</span>` : ''}${t.hint ? `<br><span class="small">${esc(t.hint)}</span>` : ''}</span><span class="small muted">${msText(t.ms)}</span></li>`).join('')}</ul></div>`;
    wireCopy($('#tests'));
  }, 'Testing …');
};

/* ---------------------------------------------------------------- settings */

VIEWS.settings = async () => {
  const st = await loadState().catch(() => null);
  const addrs = st ? st.addresses.filter((a) => a.kind !== 'loopback') : [];
  const p = S.privacy; const sp = S.special; const e = S.encrypted; const b = S.blocking; const tls = META.tls;
  let zones = []; try { zones = Intl.supportedValuesOf('timeZone'); } catch { /* old browser */ }
  $('#main').innerHTML = `
    ${head('Settings', 'Network, privacy, encrypted DNS, access from other programs, backup.')}
    <form id="f">
    <div class="card"><h2>Network</h2>
      ${opt('Listen on', 'Automatic follows the addresses of the Umbrel when they change.', `<select id="lmode">${options([['auto', 'automatic'], ['manual', 'only the ones I pick']], S.listen.mode)}</select>`)}
      <div id="pick" ${S.listen.mode === 'manual' ? '' : 'hidden'} class="checks one">${addrs.map((a) => `<label><input type="checkbox" value="${esc(a.bind)}" ${S.listen.mode === 'manual' ? (S.listen.addresses.includes(a.bind) || S.listen.addresses.includes(a.address) ? 'checked' : '') : 'checked'}> <code>${esc(a.address)}</code> <span class="muted small">${esc(KIND[a.kind])} · ${esc(a.iface)}</span></label>`).join('')}</div>
      ${opt('Devices in the same network may ask', 'Whatever address your provider gives them, also over IPv6. Leave this on.', switchHtml('alocal', S.access.local, 'Same network'))}
      <label class="f"><span>These networks may ask too</span><textarea id="nets" rows="4" spellcheck="false">${esc(S.access.networks.join('\n'))}</textarea><small>Everyone else is refused, so the resolver is never open to the internet. The private networks and Tailscale are in by default.</small></label>
      ${opt('Limit per device', 'Queries, in this many seconds. Stops devices that go wild. 0 turns it off.', `<span class="row end"><input type="number" id="rl" min="0" max="1000000" value="${S.rateLimit.count}" aria-label="Queries"> in <input type="number" id="rs" min="1" max="3600" value="${S.rateLimit.seconds}" aria-label="Seconds"></span>`)}
      ${opt('Take the device address from the router', 'For routers that pass lookups on and add who asked (EDNS client subnet, for example OpenWrt with <code>add-subnet=32,128</code>).', switchHtml('ecs', S.ecs, 'EDNS client subnet'))}
      ${zones.length ? opt('Time zone', 'For schedules and the nightly update.', `<select id="tz">${options([['', 'UTC'], ...zones.map((z) => [z, z.replace(/_/g, ' ')])], S.timezone)}</select>`) : ''}
    </div>
    <div class="card"><h2>Privacy</h2>
      ${opt('The query log shows', 'Counts for new queries; what is already stored stays until you delete it.', `<select id="level">${options([[0, 'everything'], [1, 'devices, but not names'], [2, 'neither names nor devices'], [3, 'numbers only']], p.level)}</select>`)}
      ${opt('Keep it on the Umbrel', 'Off: only in memory, for one day, gone after a restart. What is stored already stays until you delete it.', switchHtml('pdb', p.database, 'Keep on disk'))}
      ${opt('for', 'Days. About 50 MB per million queries.', `<input type="number" id="days" min="1" max="3650" value="${p.days}">`)}
      ${opt('Log address lookups only', 'Leaves out HTTPS, PTR, TXT and other record types.', switchHtml('onlya', p.onlyAddresses, 'Address lookups only'))}
      ${opt('Leave out the Umbrel itself', 'Lookups that programs on the Umbrel send to 127.0.0.1.', switchHtml('skipl', p.skipLocal, 'Leave out the Umbrel'))}
      <div class="grid2"><label class="f"><span>Names to leave out of the dashboard</span><textarea id="hd" rows="2" spellcheck="false">${esc(p.hideDomains.join('\n'))}</textarea></label><label class="f"><span>Devices to leave out (IP addresses)</span><textarea id="hc" rows="2" spellcheck="false">${esc(p.hideClients.join('\n'))}</textarea></label></div>
      <button type="button" class="danger" id="clearlog">Delete the query log</button>
    </div>
    <div class="card"><h2>Blocking, details</h2>
      ${opt('Look behind aliases', 'Some trackers hide behind a name of the site you visit. The name it leads to is checked too.', switchHtml('cname', b.cname, 'Look behind aliases'))}
      ${opt('Say why', 'Tells the device in the answer which list blocked the name (extended DNS error). Newer browsers can show it.', switchHtml('ede', b.ede, 'Say why'))}
      ${opt('Devices remember a block for', 'Seconds. Short, so that allowing a name works at once.', `<input type="number" id="bttl" min="0" max="86400" value="${b.ttl}">`)}
      ${opt('Keep Firefox on this resolver', 'Tells Firefox not to switch to its own DNS over HTTPS by itself.', switchHtml('moz', sp.mozilla, 'Firefox'))}
      ${opt('Keep Apple devices on this resolver', 'iCloud Private Relay sends lookups past it. The devices show a note that it is not available in this network.', switchHtml('relay', sp.relay, 'iCloud Private Relay'))}
      ${opt('No switch to other encrypted servers', 'Devices do not get told about another encrypted DNS server (<code>_dns.resolver.arpa</code>).', switchHtml('ddr', sp.ddr, 'Encrypted servers'))}
    </div>
    ${saveBar('Takes effect at once.')}</form>

    <div class="card"><h2>Encrypted DNS for your devices</h2>
      <p class="small muted">Lets phones and browsers ask over HTTPS or TLS, also from outside when they can reach the Umbrel. They only accept a real certificate for a host name, for example from Let's Encrypt or from Tailscale (<code>tailscale cert</code>). Keep the ports closed in your router unless you know what you are doing.</p>
      ${tls ? `<p class="small">Certificate for <b>${esc(tls.names)}</b>, valid until <b class="${Date.parse(tls.until) < Date.now() + 14 * 864e5 ? 'err-text' : ''}">${day(tls.until)} ${new Date(tls.until).getFullYear()}</b> (${esc(tls.issuer)})</p>
        <form id="enc">${opt('DNS over HTTPS', 'Port', `<span class="row end"><input type="number" id="dohp" value="${e.dohPort}" aria-label="Port">${switchHtml('doh', e.doh, 'DNS over HTTPS')}</span>`)}${opt('DNS over TLS', 'Port; phones only use 853', `<span class="row end"><input type="number" id="dotp" value="${e.dotPort}" aria-label="Port">${switchHtml('dot', e.dot, 'DNS over TLS')}</span>`)}
        <div class="row spaced-s"><label class="row grow">Host name <input type="text" id="ehost" class="grow" value="${esc(e.hostname)}" placeholder="dns.example.com"></label><button>Save</button><button type="button" class="ghost" id="rmtls">Remove certificate</button></div></form>` : ''}
      <details class="spaced"${tls ? '' : ' open'}><summary>${tls ? 'New certificate' : 'Certificate'}</summary><form id="cert"><div class="grid2"><label class="f"><span>Certificate, with chain (PEM)</span><textarea name="cert" rows="4" placeholder="-----BEGIN CERTIFICATE-----" spellcheck="false" required></textarea></label><label class="f"><span>Private key (PEM)</span><textarea name="key" rows="4" placeholder="-----BEGIN PRIVATE KEY-----" spellcheck="false" autocomplete="off" required></textarea></label></div><button>Use this certificate</button></form></details></div>

    <div class="card"><h2>For other programs (API)</h2><p class="small muted">Home Assistant, scripts, a status screen. Address: <code>${esc(location.origin)}/api/v1/</code> with <code>status</code>, <code>summary</code>, <code>queries</code>, <code>metrics</code> (Prometheus) and <code>blocking</code>. Send the token as <code>Authorization: Bearer …</code></p>
      ${S.tokens.length ? `<table class="t"><tbody>${S.tokens.map((t) => `<tr><td><b>${esc(t.name)}</b> <span class="chip">${t.write ? 'may pause blocking' : 'read only'}</span></td><td class="small muted">${ago(t.createdAt)}</td><td class="acts"><button class="small ghost" data-t="${t.id}">Remove</button></td></tr>`).join('')}</tbody></table>` : ''}
      <form id="tok" class="row spaced-s"><input type="text" name="name" class="grow" placeholder="Name, for example Home Assistant" required><label class="row small"><input type="checkbox" name="write"> may pause blocking</label><button>Create a token</button></form><div id="secret"></div></div>

    <div class="card"><h2>Backup, and coming from Pi-hole</h2>
      <div class="row"><button id="backup">Download a backup</button><label class="btnlike">Restore a backup …<input type="file" id="restore" accept=".json,application/json"></label><label class="btnlike">Import from Pi-hole …<input type="file" id="pihole" accept=".zip,.gz,.tgz"></label></div>
      <p class="small muted">The backup has all settings and your own lists. From Pi-hole, take the file under Settings → Teleporter (version 5 or 6): lists, domains, regexes, groups, devices, local DNS entries and DHCP reservations are added to what you have here.</p><div id="report"></div></div>
    <div class="card"><h2>Start over</h2><p class="small muted">Every setting back to the default. Your lists stay, switched off.</p><button class="danger" id="reset">Reset all settings</button></div>`;

  $('#lmode').onchange = (x) => { $('#pick').hidden = x.target.value !== 'manual'; };
  $('#f').onsubmit = (x) => { x.preventDefault(); act($('#save'), async () => {
    await save('PUT', 'settings', {
      listen: { mode: $('#lmode').value, addresses: $$('#pick input:checked').map((i) => i.value) }, access: { local: $('#alocal').checked, networks: $('#nets').value }, rateLimit: { count: Number($('#rl').value), seconds: Number($('#rs').value) }, ecs: $('#ecs').checked, ...($('#tz') ? { timezone: $('#tz').value } : {}),
      privacy: { level: Number($('#level').value), database: $('#pdb').checked, days: Number($('#days').value), onlyAddresses: $('#onlya').checked, skipLocal: $('#skipl').checked, hideDomains: $('#hd').value, hideClients: $('#hc').value },
      blocking: { cname: $('#cname').checked, ede: $('#ede').checked, ttl: Number($('#bttl').value) }, special: { mozilla: $('#moz').checked, relay: $('#relay').checked, ddr: $('#ddr').checked },
    });
    route();
  }, 'Saving …'); };
  $('#clearlog').onclick = (x) => { if (confirm('Delete every logged query? The statistics start again from zero. This cannot be undone.')) act(x.target, async () => { await api('POST', 'log-clear'); toast('The query log is empty.'); }); };
  if ($('#enc')) $('#enc').onsubmit = (x) => { x.preventDefault(); act($('#enc button'), () => save('PUT', 'settings', { encrypted: { doh: $('#doh').checked, dohPort: Number($('#dohp').value), dot: $('#dot').checked, dotPort: Number($('#dotp').value), hostname: $('#ehost').value } }).then(route)); };
  if ($('#rmtls')) $('#rmtls').onclick = (x) => { if (confirm('Remove the certificate? Encrypted DNS is switched off.')) act(x.target, () => save('DELETE', 'tls', undefined, 'Removed.').then(route)); };
  $('#cert').onsubmit = (x) => { x.preventDefault(); act($('#cert button'), () => save('PUT', 'tls', Object.fromEntries(new FormData(x.target)), 'The certificate is in place. Switch on HTTPS or TLS now.').then(route)); };
  $('#tok').onsubmit = (x) => { x.preventDefault(); act($('#tok button'), async () => { const f = new FormData(x.target); const r = await save('POST', 'tokens', { name: f.get('name'), write: !!f.get('write') }, 'Token created.'); x.target.reset(); $('#secret').innerHTML = `<div class="notice ok">Copy it now, it is not shown again: <code class="wrap">${esc(r.secret)}</code> <button class="small" data-copy="${esc(r.secret)}">Copy</button></div>`; wireCopy($('#secret')); }); };
  $$('[data-t]').forEach((x) => { x.onclick = () => act(x, () => save('DELETE', `tokens/${x.dataset.t}`, undefined, 'Token removed.').then(route)); });
  $('#backup').onclick = (x) => act(x.target, async () => { const d = await api('GET', 'backup'); const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([JSON.stringify(d, null, 1)], { type: 'application/json' })); a.download = `home-resolver-${new Date().toISOString().slice(0, 10)}.json`; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000); });
  const file = (id, fn) => { $(id).onchange = async (x) => { const f = x.target.files[0]; x.target.value = ''; if (f) { try { await fn(f); } catch (y) { toast(y.message, true); } } }; };
  file('#restore', async (f) => { let d; try { d = JSON.parse(await f.text()); } catch { throw new Error('This file is not a backup.'); } if (!confirm(`Replace all settings and your own lists with the backup${d.exportedAt ? ` of ${new Date(d.exportedAt).toLocaleString()}` : ''}?`)) return; const r = await save('POST', 'restore', d, 'The backup is in place.'); if (r.downloading) toast(`${plural(r.downloading, 'list')} being downloaded.`); route(); });
  file('#pihole', async (f) => { toast('Reading the file …'); const r = await save('POST', 'import', f, 'Imported.'); const n = r.report; const parts = [[n.lists, 'list'], [n.rules, 'domain rule'], [n.groups, 'group'], [n.clients, 'device'], [n.records, 'local DNS entry', 'local DNS entries'], [n.zones, 'forwarded network'], [n.dhcp, 'DHCP reservation'], [n.upstream, 'DNS server']].filter(([c]) => c).map(([c, l, m]) => plural(c, l, m)); $('#report').innerHTML = `<div class="notice ok">Taken over from Pi-hole: ${parts.join(', ') || 'nothing new'}.${n.skipped.length ? `<details><summary>${plural(n.skipped.length, 'entry', 'entries')} skipped</summary><ul class="small">${n.skipped.slice(0, 100).map((s) => `<li>${esc(s)}</li>`).join('')}</ul></details>` : ''}</div>`; });
  $('#reset').onclick = (x) => { if (confirm('Put every setting back to its default? Groups, rules, local names and devices are removed. Make a backup first if you are not sure.')) act(x.target, () => save('POST', 'reset', {}, 'Settings are back to the defaults.').then(route)); };
};
