'use strict';
/* How names are looked up, names at home, DHCP */

VIEWS.upstream = async () => {
  const u = structuredClone(S.upstream); const c = S.cache;
  const st = await loadState().catch(() => null);
  const numbers = new Map((st ? st.upstreams : []).map((x) => [x.address, x]));
  const draw = () => {
    const need = u.mode === 'forward' || u.fallback;
    const have = new Set(u.servers.map((s) => s.address));
    $('#main').innerHTML = `
      ${head('Resolver', 'Where answers come from when a name is not known yet.')}
      <form id="f">
      <div class="card">
        <label class="choice${u.mode === 'recursive' ? ' on' : ''}"><input type="radio" name="mode" value="recursive" ${u.mode === 'recursive' ? 'checked' : ''}><span><b>Resolver: ask the root servers and work down</b><small>No DNS provider sees what your devices look up. The first lookup of a name takes a little longer. Your internet provider can see the questions on the way, as they are not encrypted.</small></span></label>
        <label class="choice${u.mode === 'forward' ? ' on' : ''}"><input type="radio" name="mode" value="forward" ${u.mode === 'forward' ? 'checked' : ''}><span><b>Forwarder: pass questions on to DNS servers you choose</b><small>Encrypted with HTTPS or TLS: your internet provider sees nothing, but the DNS provider you choose sees everything. Also the way out when your network blocks DNS to the outside.</small></span></label>
        ${u.mode === 'recursive' ? opt('Use DNS servers as a fallback', 'Only when the own lookup fails or takes longer than 3 seconds, ask the servers below.', switchHtml('fallback', u.fallback, 'Fallback')) : opt('Check DNSSEC', 'Refuses forged answers for signed names, even when the DNS server does not check. Turn it off only if your servers have problems with it.', switchHtml('dnssec', u.dnssec, 'Check DNSSEC'))}
      </div>
      <div class="card${need ? '' : ' off'}"><h2>DNS servers</h2>
        ${u.servers.length ? `<table class="t"><thead><tr><th>On</th><th>Server</th><th>Now</th><th></th></tr></thead><tbody>${u.servers.map((s, i) => { const n = numbers.get(s.address); return `<tr data-i="${i}"><td>${switchHtml(`s-${i}`, s.enabled, s.name)}</td><td><b>${esc(s.name)}</b> ${/^https:/.test(s.address) ? '<span class="chip ok">HTTPS</span>' : /^tls:/.test(s.address) ? '<span class="chip ok">TLS</span>' : '<span class="chip warn">not encrypted</span>'}<br><span class="small muted mono wrap">${esc(s.address)}</span></td>
          <td class="small">${!n || !n.asked ? '–' : n.down ? `<span class="chip err">no answer</span> ${esc(n.error || '')}` : `${n.avgMs === null ? '' : `${msText(n.avgMs)}, `}${plural(n.asked, 'question')}${n.failed ? `, ${fmt(n.failed)} failed` : ''}`}</td><td class="acts">${u.strategy === 'order' && i ? '<button type="button" class="small" data-up aria-label="Move up">↑</button> ' : ''}<button type="button" class="small ghost" data-del>Remove</button></td></tr>`; }).join('')}</tbody></table>` : `<p class="empty">${need ? 'Add at least one.' : 'Not needed: the resolver asks nobody else.'}</p>`}
        <div class="row spaced"><select id="preset" class="grow" aria-label="Known servers"><option value="">Add a known server …</option>${CAT.upstreams.filter((p) => !have.has(p.address)).map((p) => `<option value="${esc(p.address)}">${esc(p.name)}: ${esc(p.note)}</option>`).join('')}</select></div>
        <div class="row spaced-s"><input type="text" id="own" class="grow" placeholder="or your own: 9.9.9.9, tls://dns.example, https://dns.example/dns-query" spellcheck="false"><button type="button" id="addown">Add</button></div>
        ${u.servers.length > 1 ? opt('With several servers', 'If one does not answer, the next one is asked in any case.', `<select id="strategy">${options([['fastest', 'ask the fastest'], ['parallel', 'ask all, take the first answer'], ['order', 'in this order'], ['balance', 'take turns']], u.strategy)}</select>`) : ''}
      </div>
      <div class="card"><h2>Cache</h2>
        ${opt('Refresh popular names early', 'Names that are used often are looked up again just before they expire.', switchHtml('prefetch', c.prefetch, 'Refresh early'))}
        ${opt('Use an expired answer when needed', 'If a new lookup fails or takes longer than 1.8 seconds, the last known answer is used. Keeps things working when the internet is shaky.', switchHtml('stale', c.stale, 'Expired answers'))}
        ${opt('Names in the fast cache', 'Pi-hole keeps 10,000. 0 turns it off; Unbound still has its own.', `<input type="number" id="entries" min="0" max="200000" value="${c.entries}">`)}
        ${opt('Keep answers at least', 'Seconds. 0: as long as the owner of the name says. More than 60 can lead to outdated addresses.', `<input type="number" id="minTtl" min="0" max="3600" value="${c.minTtl}">`)}
        ${opt('Keep answers at most', 'Seconds. 86400 is a day.', `<input type="number" id="maxTtl" min="60" max="604800" value="${c.maxTtl}">`)}
        ${opt("Unbound's memory", 'Small: 48 MB, medium: 192 MB, large: 384 MB at most.', `<select id="size">${options([['small', 'small'], ['medium', 'medium'], ['large', 'large']], c.size)}</select>`)}
        <div class="row spaced"><button type="button" id="flush">Empty the cache now</button></div>
      </div>
      <div class="card"><h2>Protection</h2>
        ${opt('DNS rebinding protection', 'Names from the internet may not lead to addresses in your home network. Some websites use that trick to reach your router.', switchHtml('rebind', S.rebindProtection, 'Rebinding protection'))}
        <label class="f"><span>Domains that may lead into the home network</span><textarea id="rebex" rows="2" placeholder="plex.direct" spellcheck="false">${esc(S.rebindExceptions.join('\n'))}</textarea></label>
        ${opt('IPv6', 'Ask name servers over IPv6 too. Automatic: when the Umbrel has a public IPv6 address.', `<select id="ipv6">${options([['auto', 'automatic'], ['on', 'on'], ['off', 'off']], S.ipv6)}</select>`)}
      </div>
      ${saveBar('Takes effect at once, nobody loses the connection.')}</form>`;
    const keep = () => { if ($('#fallback')) u.fallback = $('#fallback').checked; if ($('#dnssec')) u.dnssec = $('#dnssec').checked; if ($('#strategy')) u.strategy = $('#strategy').value; };
    $$('[name=mode]').forEach((r) => { r.onchange = () => { keep(); u.mode = r.value; draw(); }; });
    if ($('#fallback')) $('#fallback').onchange = () => { keep(); draw(); };
    if ($('#strategy')) $('#strategy').onchange = () => { keep(); draw(); };
    $$('[data-i]').forEach((tr) => { const i = Number(tr.dataset.i); $('.switch input', tr).onchange = (e) => { u.servers[i].enabled = e.target.checked; }; $('[data-del]', tr).onclick = () => { keep(); u.servers.splice(i, 1); draw(); }; if ($('[data-up]', tr)) $('[data-up]', tr).onclick = () => { keep(); u.servers.splice(i - 1, 0, ...u.servers.splice(i, 1)); draw(); }; });
    $('#preset').onchange = (e) => { const p = CAT.upstreams.find((x) => x.address === e.target.value); if (p) { keep(); u.servers.push({ name: p.name, address: p.address, enabled: true }); draw(); } };
    const own = () => { const a = $('#own').value.trim(); if (a) { keep(); u.servers.push({ name: '', address: a, enabled: true }); draw(); } };
    $('#addown').onclick = own; $('#own').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); own(); } };
    $('#flush').onclick = (e) => act(e.target, async () => { const r = await api('POST', 'flush'); toast(`Cache emptied (${plural(r.cleared, 'name')}).`); });
    $('#f').onsubmit = (e) => { e.preventDefault(); keep(); act($('#save'), async () => {
      const n = (id) => Number($(id).value);
      await save('PUT', 'settings', { upstream: u, ipv6: $('#ipv6').value, rebindProtection: $('#rebind').checked, rebindExceptions: $('#rebex').value, cache: { size: $('#size').value, entries: n('#entries'), minTtl: n('#minTtl'), maxTtl: n('#maxTtl'), prefetch: $('#prefetch').checked, stale: $('#stale').checked } });
      route();
    }, 'Saving …'); };
  };
  draw();
};

/* ---------------------------------------------------------------- local names */

VIEWS.names = async () => {
  const recs = S.records.map((r) => ({ ...r })); const zones = S.forwardZones.map((z) => ({ ...z }));
  const st = await loadState().catch(() => null);
  const gw = st && st.gateway; const HINT = { A: '192.168.1.20', AAAA: 'fd00::20', CNAME: 'other-name.home.arpa', TXT: 'any text', MX: '10 mail.home.arpa', SRV: '0 5 5060 sip.home.arpa', PTR: 'nas.home.arpa' };
  const cidr = st && (st.subnets.find((c) => gw && c.startsWith(gw.ip.split('.').slice(0, 2).join('.'))) || null);
  const draw = () => {
    const d = S.domain;
    $('#main').innerHTML = `
      ${head('Local names', 'Names for devices at home that the internet does not know.')}
      <form id="f">
      <div class="card"><h2>Names</h2>
        <p class="muted small">For example <code>nas.${esc(d.name)}</code> → <code>192.168.1.20</code>. <code>*.apps.${esc(d.name)}</code> covers everything below it. The other way round (address → name) works by itself. An alias (CNAME) may also lead to a name on the internet.</p>
        ${recs.length ? `<table class="t"><thead><tr><th>Name</th><th>Type</th><th>Leads to</th><th></th></tr></thead><tbody>${recs.map((r, i) => `<tr data-i="${i}"><td><input type="text" data-k="name" value="${esc(r.name)}" placeholder="nas.${esc(d.name)}" spellcheck="false" aria-label="Name"></td><td><select data-k="type" aria-label="Type">${options([['A', 'IPv4 (A)'], ['AAAA', 'IPv6 (AAAA)'], ['CNAME', 'Alias (CNAME)'], ['TXT', 'Text (TXT)'], ['MX', 'Mail (MX)'], ['SRV', 'Service (SRV)'], ['PTR', 'Address → name (PTR)']], r.type)}</select></td><td><input type="text" data-k="value" value="${esc(r.value)}" placeholder="${esc(HINT[r.type])}" spellcheck="false" aria-label="Leads to"></td><td class="acts"><button type="button" class="small ghost" data-del>Remove</button></td></tr>`).join('')}</tbody></table>` : '<p class="empty">No names yet.</p>'}
        <button type="button" class="small" id="addr">+ Add a name</button></div>
      <div class="card"><h2>Ask another server for these</h2>
        <p class="muted small">Your router usually knows the names of all devices (<code>fritz.box</code>, <code>lan</code>). Questions for this domain, and for addresses in this network, go to the server you enter.</p>
        ${zones.length ? `<table class="t"><thead><tr><th>Domain</th><th>and network</th><th>Server</th><th></th></tr></thead><tbody>${zones.map((z, i) => `<tr data-z="${i}"><td><input type="text" data-k="domain" value="${esc(z.domain)}" placeholder="fritz.box" spellcheck="false" aria-label="Domain"></td><td><input type="text" data-k="network" value="${esc(z.network)}" placeholder="192.168.178.0/24" spellcheck="false" aria-label="Network"></td><td><input type="text" data-k="server" value="${esc(z.server)}" placeholder="${esc(gw ? gw.ip : '192.168.178.1')}" spellcheck="false" aria-label="Server"></td><td class="acts"><button type="button" class="small ghost" data-del>Remove</button></td></tr>`).join('')}</tbody></table>` : ''}
        <div class="row spaced-s"><button type="button" class="small" id="addz">+ Add</button>${gw && !zones.some((z) => z.server === gw.ip) ? `<button type="button" class="small" id="addgw">+ Your router ${esc(gw.ip)}</button>` : ''}</div></div>
      <div class="card"><h2>Rules for home</h2>
        ${opt('Home domain', 'Devices with an address from DHCP get names in it. <code>home.arpa</code> is reserved for homes. Do not use a domain that exists on the internet.', `<input type="text" id="dname" value="${esc(d.name)}" spellcheck="false">`)}
        ${opt('Short names', '<code>nas</code> is found like <code>nas.home.arpa</code>.', switchHtml('expand', d.expand, 'Short names'))}
        ${opt('Keep the home domain at home', 'Unknown names in it are never asked on the internet.', switchHtml('dlocal', d.local, 'Keep at home'))}
        ${opt('Never pass on names without a dot', '<code>printer</code> says nothing to servers on the internet.', switchHtml('needed', S.domainNeeded, 'Names without a dot'))}
        ${opt('Never pass on private addresses', 'Questions like "who is 192.168.1.20?" stay at home.', switchHtml('bogus', S.bogusPriv, 'Private addresses'))}
        ${opt('Ask the router for device names', 'So the dashboard shows "TV" and not 192.168.1.37.', switchHtml('rnames', S.routerNames, 'Device names'))}
        <p class="small muted">The panel's address in DNS: <code>resolver.${esc(d.name)}</code> always leads to the Umbrel.</p></div>
      ${saveBar('Takes effect at once.')}</form>`;
    for (const [sel, list, key] of [['[data-i]', recs, 'i'], ['[data-z]', zones, 'z']]) $$(sel).forEach((tr) => { const i = Number(tr.dataset[key]); $$('[data-k]', tr).forEach((el) => { el.oninput = () => { list[i][el.dataset.k] = el.value; if (el.dataset.k === 'type') draw(); }; }); $('[data-del]', tr).onclick = () => { list.splice(i, 1); draw(); }; });
    const last = (sel) => { const x = $$(sel); x[x.length - 1].focus(); };
    $('#addr').onclick = () => { recs.push({ type: 'A', name: '', value: '' }); draw(); last('[data-i] [data-k=name]'); };
    $('#addz').onclick = () => { zones.push({ domain: '', network: '', server: '' }); draw(); last('[data-z] [data-k=domain]'); };
    if ($('#addgw')) $('#addgw').onclick = () => { const p = cidr && cidr.split('/'); const net = p && Number(p[1]) >= 24 ? `${p[0].split('.').slice(0, 3).join('.')}.0/24` : p ? `${p[0].split('.').slice(0, 2).join('.')}.0.0/16` : ''; zones.push({ domain: gw.ip.startsWith('192.168.178.') ? 'fritz.box' : 'lan', network: net, server: gw.ip }); draw(); toast('Check the domain your router uses, then save.'); };
    $('#f').onsubmit = (e) => { e.preventDefault(); act($('#save'), async () => {
      const filled = (list, keys) => list.filter((x) => keys.some((k) => String(x[k] || '').trim()));
      await save('PUT', 'settings', { records: filled(recs, ['name', 'value']), forwardZones: filled(zones, ['domain', 'network', 'server']), domain: { name: $('#dname').value, expand: $('#expand').checked, local: $('#dlocal').checked }, domainNeeded: $('#needed').checked, bogusPriv: $('#bogus').checked, routerNames: $('#rnames').checked });
      route();
    }, 'Saving …'); };
  };
  draw();
};

/* ---------------------------------------------------------------- DHCP */

VIEWS.dhcp = async () => {
  const [st, net] = await Promise.all([loadState(), api('GET', 'network').catch(() => ({ leases: [], devices: [] }))]);
  const d = structuredClone(S.dhcp);
  const lan = st.using.find((a) => a.kind === 'lan'); const ifs = [...new Set(st.addresses.filter((a) => a.kind === 'lan').map((a) => a.iface))];
  const base = lan ? lan.address.split('.').slice(0, 3).join('.') : '192.168.1';
  if (!d.start) { d.start = `${base}.100`; d.end = `${base}.200`; d.router = st.gateway ? st.gateway.ip : `${base}.1`; }
  let found = null;
  const draw = () => {
    $('#main').innerHTML = `
      ${head('DHCP', 'Gives devices their address, and with it this DNS server. Useful when your router does not let you change the DNS server.')}
      ${d.enabled && S.dhcp.enabled ? '' : `<div class="notice info"><b>Only one DHCP server per network.</b> Turn off DHCP in the router first, or devices get addresses from both. While the Umbrel is off, new devices cannot join your network, so leave this off if the router can hand out the DNS address itself.</div>`}
      <form id="f">
      <div class="card">
        ${opt('DHCP server', S.dhcp.enabled ? 'Running.' : 'Off.', switchHtml('on', d.enabled, 'DHCP server'))}
        <div class="grid2"><label class="f"><span>First address</span><input type="text" id="start" value="${esc(d.start)}"></label><label class="f"><span>Last address</span><input type="text" id="end" value="${esc(d.end)}"></label>
          <label class="f"><span>Router</span><input type="text" id="router" value="${esc(d.router)}"></label><label class="f"><span>Netmask</span><input type="text" id="netmask" value="${esc(d.netmask)}" placeholder="automatic"></label>
          <label class="f"><span>Addresses are valid for</span><input type="text" id="lease" value="${esc(d.lease)}" placeholder="24h"></label>${ifs.length > 1 ? `<label class="f"><span>Network interface</span><select id="iface">${options([['', 'automatic'], ...ifs.map((i) => [i, i])], d.iface)}</select></label>` : ''}</div>
        <div class="row"><button type="button" id="probe">Look for other DHCP servers</button><span class="small" id="found" aria-live="polite"></span></div>
      </div>
      <div class="card"><h2>Always the same address</h2><p class="small muted">Reserves an address or a name for a device.</p>
        ${d.hosts.length ? `<table class="t"><thead><tr><th>MAC address</th><th>Address</th><th>Name</th><th></th></tr></thead><tbody>${d.hosts.map((h, i) => `<tr data-i="${i}"><td><input type="text" data-k="mac" value="${esc(h.mac)}" placeholder="aa:bb:cc:dd:ee:ff" aria-label="MAC address"></td><td><input type="text" data-k="ip" value="${esc(h.ip)}" placeholder="${base}.20" aria-label="Address"></td><td><input type="text" data-k="name" value="${esc(h.name)}" placeholder="nas" aria-label="Name"></td><td class="acts"><button type="button" class="small ghost" data-del>Remove</button></td></tr>`).join('')}</tbody></table>` : '<p class="empty">None.</p>'}
        <button type="button" class="small" id="addh">+ Add</button></div>
      <div class="card"><h2>More</h2>
        ${opt('IPv6', 'Announces this resolver over IPv6 as well (stateless DHCPv6 and router advertisements). Addresses still come from the router.', switchHtml('v6', d.ipv6, 'IPv6'))}
        ${opt('Name this server three times', 'Some devices add a DNS server of their own when they get only one.', switchHtml('multi', d.multiDns, 'Three times'))}
        ${opt('Only known devices', 'Addresses only for the devices in the table above.', switchHtml('known', d.ignoreUnknown, 'Only known devices'))}
        ${opt('Rapid commit', 'Hands out addresses in two steps instead of four. Only when this is surely the only DHCP server.', switchHtml('rapid', d.rapidCommit, 'Rapid commit'))}
        ${opt('Write a log', "In the app's log on the Umbrel (service dhcp).", switchHtml('dlog', d.logging, 'Log'))}
        ${opt('Time server', 'Also answers devices that ask for the time (NTP).', switchHtml('ntp', S.ntp, 'Time server'))}
      </div>${saveBar('')}</form>
      <div class="card"><h2>${plural(net.leases.length, 'address', 'addresses')} given out</h2>${net.leases.length ? `<table class="t"><thead><tr><th>Address</th><th>Name</th><th>MAC address</th><th>Valid until</th><th></th></tr></thead><tbody>${net.leases.map((l, i) => `<tr><td class="mono">${esc(l.ip)}</td><td>${esc(l.name || '')}</td><td class="mono small">${esc(l.mac || '')}</td><td class="small">${l.expires ? `${day(l.expires)}, ${time(l.expires)}` : 'forever'}</td><td class="acts">${l.mac && !l.ip.includes(':') && !d.hosts.some((h) => h.mac === l.mac) ? `<button class="small" data-keep="${i}">Keep this address</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="empty">None yet.</p>'}</div>`;
    const keep = () => { for (const k of ['start', 'end', 'router', 'netmask', 'lease', 'iface']) if ($(`#${k}`)) d[k] = $(`#${k}`).value.trim(); d.enabled = $('#on').checked; d.ipv6 = $('#v6').checked; d.multiDns = $('#multi').checked; d.ignoreUnknown = $('#known').checked; d.rapidCommit = $('#rapid').checked; d.logging = $('#dlog').checked; };
    const probe = async () => { const r = await api('POST', 'dhcp-probe'); found = r.servers.filter((s) => !lan || s.server !== lan.address); $('#found').className = `small ${found.length ? 'err-text' : 'ok-text'}`; $('#found').textContent = found.length ? `${found.map((s) => s.server).join(', ')} already gives out addresses${found[0].dns.length ? ` (DNS server: ${found[0].dns.join(', ')})` : ''}. Turn it off there first.` : 'No other DHCP server answered.'; };
    $('#probe').onclick = (e) => act(e.target, probe, 'Looking (5 seconds) …');
    $$('[data-i]').forEach((tr) => { const h = d.hosts[tr.dataset.i]; $$('[data-k]', tr).forEach((el) => { el.oninput = () => { h[el.dataset.k] = el.value; }; }); $('[data-del]', tr).onclick = () => { keep(); d.hosts.splice(Number(tr.dataset.i), 1); draw(); }; });
    $('#addh').onclick = () => { keep(); d.hosts.push({ mac: '', ip: '', name: '' }); draw(); };
    $$('[data-keep]').forEach((b) => { b.onclick = () => { keep(); const l = net.leases[b.dataset.keep]; d.hosts.push({ mac: l.mac, ip: l.ip, name: (l.name || '').replace(/[^a-z0-9-]/g, '') }); draw(); toast('Save to keep it.'); }; });
    $('#f').onsubmit = (e) => { e.preventDefault(); keep(); act($('#save'), async () => {
      if (d.enabled && !S.dhcp.enabled) { toast('Looking for other DHCP servers first …'); await probe().catch(() => {}); if (found && found.length && !confirm(`${found.map((s) => s.server).join(', ')} already gives out addresses in this network. With two DHCP servers devices end up with a wrong setup. Turn this one on anyway?`)) return; }
      await save('PUT', 'settings', { dhcp: { ...d, hosts: d.hosts.filter((h) => h.mac || h.ip || h.name) }, ntp: $('#ntp').checked }); route();
    }, 'Saving …'); };
  };
  draw();
};
