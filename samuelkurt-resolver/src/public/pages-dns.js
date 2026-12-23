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

/* ---------------------------------------------------------------- local DNS: your own answers */

const RT = [['A', 'A (IPv4 address)'], ['AAAA', 'AAAA (IPv6 address)'], ['CNAME', 'CNAME (another name)'], ['TXT', 'TXT (text)'], ['MX', 'MX (mail server)'], ['SRV', 'SRV (service)'], ['PTR', 'PTR (address to name)']];
const RHINT = { A: '185.15.58.224', AAAA: '2a02:ec80:300:ed1a::1', CNAME: 'other-name.example.org', TXT: 'any text', MX: '10 mail.example.org', SRV: '0 5 5060 sip.example.org', PTR: 'nas.home.arpa' };
const LIST_HINT = 'wikipedia.org      A      185.15.58.224\nnas.home.arpa      A      192.168.1.20\n*.apps.home.arpa   A      192.168.1.9\nwww.example.org    CNAME  example.org\n\n# a hosts file works too\n192.168.1.30  printer.home.arpa printer';

VIEWS.names = async () => {
  const st = await loadState().catch(() => null);
  const zones = S.forwardZones.map((z) => ({ ...z }));
  const gw = st && st.gateway;
  const cidr = st && (st.subnets.find((c) => gw && c.startsWith(`${gw.ip.split('.').slice(0, 2).join('.')}.`)) || null);
  let old = null; // the entry being changed
  let filter = ''; let editing = null; let openList = null; let done = '';
  const plain = (r) => r.name.replace(/^\*\./, '');
  const recs = () => S.records.filter((r) => !filter || r.name.includes(filter) || r.value.toLowerCase().includes(filter)).sort((a, b) => plain(a).localeCompare(plain(b)) || b.name.localeCompare(a.name) || a.type.localeCompare(b.type));
  const draw = () => {
    const d = S.domain; const list = recs();
    $('#main').innerHTML = `
      ${head('Local DNS', 'Your own answers. When a device asks for one of these names, your resolver returns what you wrote here and asks nobody else. Works for names on the internet and for names at home.')}
      <div class="card"><h2>${old ? 'Change the entry' : 'Add an entry'}</h2>
        <form id="add"><div class="answerform">
          <label>When a device asks for<input type="text" name="name" required placeholder="wikipedia.org" value="${esc(old ? old.name : '')}" spellcheck="false" autocomplete="off" autocapitalize="off"></label>
          <label>in<select name="type">${options(RT, old ? old.type : 'A')}</select></label>
          <label>answer<input type="text" name="value" required placeholder="${esc(RHINT[old ? old.type : 'A'])}" value="${esc(old ? old.value : '')}" spellcheck="false" autocomplete="off" autocapitalize="off"></label>
          <button class="primary">${old ? 'Save' : 'Add'}</button></div>
          <div class="row spaced-s small">${old ? '' : '<label class="row"><input type="checkbox" name="below"> also for everything below it (de.wikipedia.org, …)</label>'}<span class="grow"></span><button type="button" class="small ghost" id="now">Fill in the answer from the internet</button>${old ? '<button type="button" class="small ghost" id="cancel">Cancel</button>' : ''}</div></form>
        <div id="done" aria-live="polite">${done}</div>
      </div>
      <div class="card"><div class="head tight"><h2>${plural(S.records.length, 'entry', 'entries')}</h2>${S.records.length > 8 ? `<input type="search" id="flt" placeholder="Filter" value="${esc(filter)}">` : ''}</div>
        ${list.length ? `<table class="t"><thead><tr><th>Name</th><th>Type</th><th>Answer</th><th></th></tr></thead><tbody>${list.map((r) => `<tr data-r="${S.records.indexOf(r)}"><td class="mono wrap">${esc(r.name)}</td><td>${esc(r.type)}</td><td class="mono wrap">${esc(r.value)}</td><td class="acts"><button class="small" data-edit>Change</button> <button class="small ghost" data-del>Remove</button></td></tr>`).join('')}</tbody></table>` : `<p class="empty">${filter ? 'No entry matches.' : 'No entries yet.'}</p>`}
        <p class="small muted">If you set only an IPv4 address, devices get no IPv6 address for that name, so nothing gets past your answer. Mail and other records of a name on the internet keep working. Your entries win over every blocklist. Devices may remember an old answer for a while.</p></div>
      <div class="card"><div class="head tight"><h2>DNS lists</h2><button class="small" id="newlist">+ New list</button></div>
        <p class="small muted">For many names at once: write or paste them, or import a file. One entry per line, name and answer.</p>
        ${editing ? `<form class="editor" id="editor"><input type="text" id="ename" placeholder="Name of the list" value="${esc(editing.name)}" required aria-label="Name of the list">
          <textarea id="etext" class="tall spaced-s" spellcheck="false" aria-label="Entries" placeholder="${esc(LIST_HINT)}">${esc(editing.text)}</textarea>
          ${editing.samples && editing.samples.length ? `<div class="notice warn small">Not usable, please check:<ul>${editing.samples.map((x) => `<li><code>${esc(x)}</code></li>`).join('')}</ul></div>` : ''}
          <details class="small"><summary>What a line can look like</summary><p><code>wikipedia.org 185.15.58.224</code>, <code>wikipedia.org A 185.15.58.224</code>, <code>wikipedia.org = 185.15.58.224</code>, output of <code>dig</code> (<code>wikipedia.org. 300 IN A 185.15.58.224</code>), hosts files (<code>185.15.58.224 wikipedia.org</code>), tables (<code>wikipedia.org,A,185.15.58.224</code>), dnsmasq (<code>address=/example.org/192.168.1.9</code>). <code>*.example.org</code> stands for everything below a name. <code>#</code> starts a comment.</p></details>
          <div class="row"><label class="btnlike small">Import a file …<input type="file" id="efile" accept=".txt,.hosts,.conf,.csv,.zone,.list,text/plain,text/csv"></label><span class="grow"></span><button type="button" class="ghost" id="ecancel">Cancel</button><button class="primary" id="esave">${editing.id ? 'Save list' : 'Create list'}</button></div></form>` : ''}
        ${S.dnsLists.length ? `<table class="t"><thead><tr><th>On</th><th>List</th><th class="num">Entries</th><th></th></tr></thead><tbody>${S.dnsLists.map((l) => `<tr data-l="${l.id}"><td>${switchHtml(`l-${l.id}`, l.enabled, l.name)}</td><td><b>${esc(l.name)}</b> <span class="small muted">changed ${ago(l.updatedAt)}${l.skipped ? ` · <span class="warn-text">${plural(l.skipped, 'line')} not usable</span>` : ''}</span></td><td class="num">${fmt(l.count)}</td><td class="acts"><button class="small" data-show>${openList && openList.id === l.id ? 'Hide' : 'Show'}</button> <button class="small" data-edit>Edit</button> <button class="small ghost" data-del>Delete</button></td></tr>${openList && openList.id === l.id ? `<tr class="detail"><td colspan="4"><div class="scroll"><table class="t"><tbody>${openList.records.map((r) => `<tr><td class="mono wrap">${esc(r.name)}</td><td>${esc(r.type)}</td><td class="mono wrap">${esc(r.value)}</td></tr>`).join('')}</tbody></table></div>${openList.count > openList.records.length ? `<p class="small muted">The first ${openList.records.length} of ${fmt(openList.count)}.</p>` : ''}</td></tr>` : ''}`).join('')}</tbody></table><p class="small muted">If a name is in several places, the single entries above count first, then the lists from top to bottom.</p>` : editing ? '' : '<p class="empty">No lists yet.</p>'}</div>
      <div class="card" id="auto"></div>
      <div class="card"><h2>What the resolver remembers</h2><p class="small muted">Answers it has looked up lately. "Keep" makes one an entry of your own, so it stays the same from then on.</p>
        <form id="mem" class="row"><input type="search" name="q" class="grow" placeholder="part of a name; empty for the latest" autocapitalize="off"><button>Show</button></form><div id="memory"></div></div>
      <form id="f">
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
        <p class="small muted"><code>resolver.${esc(d.name)}</code> always leads to the Umbrel.</p></div>
      ${saveBar('For the two sections above. Entries and lists are saved right away.')}</form>`;
    wire();
  };
  // asks the resolver itself, so what you read here is what a device gets
  const prove = async (r) => {
    const name = r.name.replace(/^\*\./, 'test.');
    const x = await api('POST', 'test', { name, type: r.type }).catch(() => null);
    const got = x && x.answer ? x.answer.answer.map((a) => a.data) : [];
    return `<div class="notice ${got.length ? 'ok' : 'err'} small">${got.length ? '✓' : '✗'} Tested: <code>${esc(name)}</code> in ${esc(r.type)} → <code>${esc(got.join(', ') || (x && x.answer ? x.answer.rcode : 'no answer'))}</code></div>`;
  };
  // The automatic list has a card of its own. While a round runs, only its status line is refreshed, never the form.
  let auto = null; let autoTimer = null; let autoFilter = '';
  const loadAuto = async (names = true) => { const old = auto; auto = await api('GET', `auto?${names ? `q=${encodeURIComponent(autoFilter)}` : 'names=0'}`).catch((e) => ({ error: e.message })); if (!names && old && !auto.error) auto = { ...old, ...auto }; };
  const size = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
  const hours = (h) => (h < 0.75 ? 'less than an hour' : h < 1.5 ? 'about an hour' : h < 36 ? `about ${Math.round(h)} hours` : `about ${Math.round(h / 24)} days`);
  const country = (c) => { try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(c.toUpperCase()); } catch { return c.toUpperCase(); } };
  const autoStatus = (a) => {
    if (!a.enabled) return '';
    const f = a.from; const p = a.progress; const run = a.state.running;
    const from = [f.own && `${fmt(f.own)} you entered`, f.asked && `${fmt(f.asked)} your devices ask for`, f.popular && plural(f.popular, 'popular website')].filter(Boolean).join(', ');
    const text = run && a.state.phase === 'names' ? 'Collecting the names …'
      : run && a.state.phase === 'front' ? `Going through the names: <b>${fmt(p.front.done)} of ${fmt(p.front.total)}</b> … What is found is used right away.`
        : a.state.error ? esc(a.state.error)
          : a.at ? `<b>${plural(a.stored, 'name')}</b> stored${from ? ` (${from})` : ''}, ${size(a.bytes)}. Last round ${ago(a.at)}, ${f.added ? `${fmt(f.added)} new` : 'no new names'}.${a.missingCount ? ` ${plural(a.missingCount, 'name does', 'names do')} not exist or have no address.` : ''}${a.failedCount ? ` ${plural(a.failedCount, 'name')} could not be looked up last time.` : ''}` : 'The first round starts in a moment.';
    const left = p.rest.total - p.rest.done;
    const rest = p.rest.total && left > 0 && !(a.state.error && !run) ? `<div class="notice info small">In the background: <b>${fmt(p.rest.done)} of ${fmt(p.rest.total)}</b> further websites looked up, ${hours(left / (a.measured || a.now) / 3600)} to go.<progress max="${p.rest.total}" value="${p.rest.done}"></progress></div>` : '';
    const about = (n) => (n < 9.5 ? Math.round(n * 10) / 10 : fmt(Math.round(n)));
    const pace = !run || a.state.phase === 'names' ? '' : `<p class="small muted">Now ${about(a.now)} a second. ${a.limit !== null ? `Up to ${about(a.limit)} worked well; beyond that, lookups failed or got slow. It looks again regularly whether more is possible.` : a.speed === 'auto' && a.now < a.highest ? 'Still finding out how fast it can go.' : ''}</p>`;
    return `<div class="notice ${a.state.error && !run ? 'err' : 'info'} small" aria-live="polite">${text}</div>${rest}${pace}${a.state.note ? `<div class="notice warn small">${esc(a.state.note)}</div>` : ''}`;
  };
  const drawStatus = () => {
    if (!$('#astatus') || auto.error) return;
    $('#astatus').innerHTML = autoStatus(auto);
    clearTimeout(autoTimer);
    const busy = auto.state.running && auto.state.phase !== 'rest';
    if (auto.enabled) autoTimer = setTimeout(async () => { if (!$('#auto')) return; const was = busy; await loadAuto(false); if (auto.error) return; if (was && !(auto.state.running && auto.state.phase !== 'rest')) { await loadAuto(); drawNames(); } drawStatus(); }, busy || (!auto.at && !auto.state.error) ? 1200 : 10000);
  };
  // An amount: a few to choose from, or any other
  const amountHtml = (id, list, value) => { const known = list.some(([v]) => v === value); return `<select id="${id}">${options([...list, ['own', 'another amount …']], known ? value : 'own')}</select><input type="number" id="${id}n" class="num" min="0" step="1" aria-label="Amount" value="${known ? '' : value}"${known ? ' hidden' : ''}>`; };
  const amount = (id) => ($(`#${id}`).value === 'own' ? Number($(`#${id}n`).value) : Number($(`#${id}`).value));
  const amountWire = (id, max, changed = () => {}) => { const s = $(`#${id}`); const n = $(`#${id}n`); n.max = max; s.onchange = () => { n.hidden = s.value !== 'own'; n.required = !n.hidden; if (!n.hidden) n.focus(); changed(); }; n.oninput = changed; n.required = !n.hidden; };
  // What a big list costs, before you save it
  const autoCost = () => {
    const n = Math.min(auto.all, amount('apop')); const k = autoLists.length; const several = k > 1; const more = n * k - auto.front; const fast = $('#aspeed').value === 'auto'; const known = fast && auto.speed === 'auto' && auto.measured;
    $('#acost').innerHTML = more > 0 ? `<div class="notice info small">${several ? `Up to ${fmt(n * k)} websites from ${k} lists, usually far fewer, because small countries have short lists and many websites are on several` : n === auto.all ? 'All websites on the list, up to a million' : `${fmt(n)} websites`}: ${several ? 'at most' : 'about'} <b>${size(n * k * 130)}</b> on your Umbrel. The top ${fmt(Math.floor(auto.front / k))}${several ? ' of each list' : ''} are looked up in every round. The others follow in the background: ${known || !fast ? `${several ? 'up to ' : ''}<b>${hours(more / (known || auto.gentle) / 3600)}</b> at ${known ? 'the speed of the last time' : `${auto.gentle} a second`}` : `<b>${hours(more / auto.highest / 3600)}</b> at ${auto.highest} a second, longer if your connection takes less`}, and ${several ? 'up to' : 'roughly'} ${size(more * 6000)} of data for the first time, then once every 30 days.</div>` : '';
  };
  // Whose popular websites: one or more lists, each a chip that can be removed
  let autoLists = [];
  const drawLists = () => {
    const a = auto;
    const label = (c) => (c === 'auto' ? `your country (${a.home === 'world' ? 'time zone unknown: worldwide' : country(a.home)})` : c === 'world' ? 'worldwide' : country(c));
    const there = (c) => autoLists.includes(c) || (c === a.home && autoLists.includes('auto')) || (c === 'auto' && autoLists.includes(a.home));
    const more = ['auto', 'world', ...a.countries.slice().sort((x, y) => country(x).localeCompare(country(y)))].filter((c) => !there(c));
    const box = $('#alands');
    box.innerHTML = `<span class="chips">${autoLists.map((c) => `<span class="chip">${esc(label(c))}${autoLists.length > 1 ? ` <button type="button" class="chipx" data-x="${c}" aria-label="Remove ${esc(label(c))}">×</button>` : ''}</span>`).join('')}</span>${autoLists.length < 10 ? `<select id="aland" aria-label="Add a list">${options([['', 'add a country …'], ...more.map((c) => [c, label(c)])], '')}</select>` : ''}`;
    if ($('#aland')) $('#aland').onchange = (e) => { if (!e.target.value) return; autoLists = [...autoLists, e.target.value]; drawLists(); if ($('#aland')) $('#aland').focus(); };
    $$('.chipx', box).forEach((b) => { b.onclick = () => { autoLists = autoLists.filter((c) => c !== b.dataset.x); drawLists(); }; });
    autoCost();
  };
  const drawNames = () => {
    const a = auto; const el = $('#anames'); if (!el || a.error) return;
    const open = $('#anames details') && $('#anames details').open; const typing = document.activeElement === $('#afl');
    el.innerHTML = a.stored ? `<details class="spaced"${open ? ' open' : ''}><summary>Show the names</summary><input type="search" id="afl" class="spaced-s" placeholder="Part of a name, or a whole IP address" value="${esc(autoFilter)}"><div class="scroll"><table class="t"><tbody>${a.entries.map((e) => `<tr><td class="mono wrap wide">${esc(e.name)}</td><td class="mono small wrap">${esc([...e.a, ...e.aaaa].join(', '))}</td><td class="small muted nowrap">${ago(e.at)}</td></tr>`).join('') || '<tr><td>No name matches.</td></tr>'}</tbody></table></div>${a.found > a.entries.length ? `<p class="small muted">The first ${a.entries.length} of ${fmt(a.found)}.</p>` : ''}${a.missing.length ? `<p class="small muted wrap">Without an address: ${a.missing.map(esc).join(', ')}${a.missingCount > a.missing.length ? ' …' : ''}</p>` : ''}</details>` : '';
    const f = $('#afl'); if (!f) return;
    if (typing) { f.focus(); f.setSelectionRange(f.value.length, f.value.length); }
    let w; f.oninput = () => { autoFilter = f.value.trim(); clearTimeout(w); w = setTimeout(async () => { await loadAuto(); drawNames(); }, 300); };
  };
  const drawAuto = async () => {
    if (!auto) await loadAuto();
    const el = $('#auto'); if (!el) return;
    if (auto.error) { el.innerHTML = `<h2>Automatic list</h2><p class="notice err">${esc(auto.error)}</p>`; auto = null; return; }
    const a = auto; const top = (...n) => [[0, 'no'], ...n.map((x) => [x, `the top ${fmt(x)}`])];
    autoLists = a.lists.slice();
    el.innerHTML = `<div class="head tight"><h2>Automatic list</h2>${switchHtml('aon', a.enabled, 'Automatic list')}</div>
      <p class="small muted">Looks up names by itself, before anyone asks, and keeps the answers here. Because addresses change, it does so again and again. Your devices get these answers at once, and they keep working when looking up names fails.</p>
      <div id="astatus"></div>
      <form id="af">
        ${opt('Popular websites', 'Also ones nobody at home has opened yet. Which sites are popular comes from Google\'s Chrome statistics, downloaded from GitHub once a week. Sites for adults and gambling are left out.', amountHtml('apop', [...top(100, 1000, 5000, 50000), [a.all, 'all of them']], a.popular))}
        <div id="acost"></div>
        ${opt('Popular where', 'Up to 10 lists. The amount above counts for each of them; a website on several lists is stored once.', '<div id="alands"></div>')}
        ${opt('What your devices ask most', a.logged ? 'Taken from the query log of the last 30 days, asked at least 3 times. Blocked names are left out.' : 'Needs names in the query log; they are hidden now (Settings, Privacy).', amountHtml('atop', top(100, 500, 1000, 5000), a.top))}
        ${opt('Speed', `"As fast as possible" finds out how much your internet connection, your router and the DNS servers take, and stays 10% below that, at most ${a.highest} a second. While it looks for the limit, the internet may be slow for a moment.`, `<select id="aspeed">${options([['gentle', `gentle, ${a.gentle} a second`], ['auto', 'as fast as possible']], a.speed)}</select>`)}
        <label class="f"><span>Your own names or web addresses</span><textarea id="atext" rows="6" spellcheck="false" placeholder="https://de.wikipedia.org/wiki/DNS&#10;heise.de&#10;github.com, umbrel.com">${esc(a.text)}</textarea><small>One per line, or separated by commas. From a web address only the name counts. For <code>heise.de</code>, <code>www.heise.de</code> comes along.</small></label>
        ${opt('Go through them', `Your own names, what your devices ask and the top ${fmt(a.front)} websites, shared equally between the lists. Names in use are kept current in between, too.`, `<select id="amin">${options([[15, 'every 15 minutes'], [60, 'every hour'], [360, 'every 6 hours'], [1440, 'once a day']], a.minutes)}</select>`)}
        <div class="row spaced-s"><label class="btnlike small">Import a file …<input type="file" id="afile" accept=".txt,.csv,.list,.html,text/plain,text/csv"></label><span class="grow"></span><button class="primary" id="asave">${a.enabled ? 'Save and go through them now' : 'Turn on and go through them'}</button></div></form>
      <div id="anames"></div>
      <p class="small muted">Order: your entries and DNS lists first, then blocking, then this list. So it never brings back a blocked name.</p>`;
    drawStatus(); drawNames();
    amountWire('apop', a.all, autoCost); amountWire('atop', 10000); $('#aspeed').onchange = autoCost; drawLists();
    // the button and the switch always take what is in the form, saved or not
    const put = async (enabled) => {
      const r = await save('PUT', 'auto', { enabled, text: $('#atext').value, popular: Math.min(a.all, amount('apop')), lists: autoLists, top: Math.min(10000, amount('atop')), minutes: Number($('#amin').value), speed: $('#aspeed').value }, enabled ? 'Saved. Going through the names now.' : 'The automatic list is off.');
      if (r.names && r.names.skipped) toast(`${plural(r.names.skipped, 'line')} without a usable name.`, true);
      auto = null; await drawAuto();
    };
    $('#aon').onchange = (e) => act(e.target, () => put(e.target.checked));
    $('#af').onsubmit = (e) => { e.preventDefault(); act($('#asave'), () => put(true), 'Saving …'); };
    $('#afile').onchange = async (e) => { const x = e.target.files[0]; if (!x) return; const t = await x.text(); const b = $('#atext'); b.value = b.value.trim() ? `${b.value.trimEnd()}\n${t}` : t; toast(`${x.name} is in the field. Save to use it.`); };
  };
  const wire = () => {
    const f = $('#add'); const E = f.elements;
    E.type.onchange = () => { E.value.placeholder = RHINT[E.type.value]; };
    E.value.oninput = () => { const v = E.value.value.trim(); if (E.type.value === 'A' && /^[0-9a-f]*:[0-9a-f:]+$/i.test(v)) E.type.value = 'AAAA'; else if (E.type.value === 'AAAA' && /^\d+\.\d+\.\d+/.test(v)) E.type.value = 'A'; };
    f.onsubmit = (e) => { e.preventDefault(); act($('.primary', f), async () => {
      const r = await save('POST', 'records', { name: E.name.value, type: E.type.value, value: E.value.value, below: !!(E.below && E.below.checked), old }, old ? 'Changed.' : 'Added.');
      old = null; done = await prove(r.added[0]); draw(); $('#add').elements.name.focus({ preventScroll: true });
    }, 'Saving …'); };
    $('#now').onclick = (e) => act(e.target, async () => {
      const name = E.name.value.trim(); if (!name) throw new Error('Enter a name first.');
      const r = await api('POST', 'test', { name, type: E.type.value });
      const a = r.answer ? r.answer.answer.filter((x) => x.type === E.type.value).map((x) => x.data) : [];
      if (!a.length) throw new Error(`No ${E.type.value} answer for ${name}.`);
      E.value.value = /^(A|AAAA)$/.test(E.type.value) ? a.join(', ') : a[0];
    }, 'Asking …');
    if ($('#cancel')) $('#cancel').onclick = () => { old = null; draw(); };
    if ($('#flt')) $('#flt').oninput = (e) => { filter = e.target.value.toLowerCase().trim(); const at = e.target.selectionStart; draw(); const n = $('#flt'); if (n) { n.focus(); n.setSelectionRange(at, at); } };
    $$('[data-r]').forEach((tr) => {
      const r = S.records[tr.dataset.r];
      $('[data-edit]', tr).onclick = () => { old = r; done = ''; draw(); window.scrollTo(0, 0); $('#add').elements.value.focus(); };
      $('[data-del]', tr).onclick = (e) => act(e.target, () => save('POST', 'records-remove', { items: [r] }, 'Removed.').then(() => { done = ''; draw(); }));
    });
    // lists
    $('#newlist').onclick = () => { editing = { id: null, name: '', text: '' }; draw(); $('#ename').focus(); };
    $$('[data-l]').forEach((tr) => {
      const id = tr.dataset.l; const l = S.dnsLists.find((x) => x.id === id);
      $('.switch input', tr).onchange = (e) => act(e.target, () => save('PUT', `dns-lists/${id}`, { enabled: e.target.checked }, e.target.checked ? 'The list is on.' : 'The list is off.'));
      $('[data-show]', tr).onclick = (e) => act(e.target, async () => { openList = openList && openList.id === id ? null : await api('GET', `dns-lists/${id}`); draw(); });
      $('[data-edit]', tr).onclick = (e) => act(e.target, async () => { editing = await api('GET', `dns-lists/${id}`); draw(); $('#etext').focus(); });
      $('[data-del]', tr).onclick = (e) => { if (confirm(`Delete the list "${l.name}" with its ${plural(l.count, 'entry', 'entries')}?`)) act(e.target, () => save('DELETE', `dns-lists/${id}`, undefined, 'List deleted.').then(() => { openList = null; draw(); })); };
    });
    if (editing) {
      $('#efile').onchange = async (e) => { const file = e.target.files[0]; if (!file) return; const t = await file.text(); const x = $('#etext'); x.value = x.value.trim() ? `${x.value.trimEnd()}\n# from ${file.name}\n${t}` : t; if (!$('#ename').value.trim()) $('#ename').value = file.name.replace(/\.[^.]+$/, ''); toast(`${file.name} is in the list. Save it to use it.`); };
      $('#ecancel').onclick = () => { editing = null; draw(); };
      $('#editor').onsubmit = (e) => { e.preventDefault(); act($('#esave'), async () => {
        const body = { name: $('#ename').value, text: $('#etext').value };
        const r = editing.id ? await save('PUT', `dns-lists/${editing.id}`, body, 'List saved.') : await save('POST', 'dns-lists', body, 'List created.');
        const id = editing.id || r.id; const l = S.dnsLists.find((x) => x.id === id);
        if (l.skipped) { editing = { id, ...body, samples: r.samples }; toast(`${plural(l.skipped, 'line')} could not be used; see below the text.`, true); } else editing = null;
        openList = await api('GET', `dns-lists/${id}`); draw();
      }, 'Saving …'); };
    }
    drawAuto();
    // the cache
    $('#mem').onsubmit = (e) => { e.preventDefault(); act($('button', e.target), async () => {
      const r = await api('GET', `cache?q=${encodeURIComponent(new FormData(e.target).get('q').trim())}`);
      $('#memory').innerHTML = r.entries.length ? `<div class="scroll"><table class="t"><thead><tr><th>Name</th><th>Type</th><th>Answer</th><th class="num">Seconds left</th><th></th></tr></thead><tbody>${r.entries.map((x, i) => `<tr><td class="mono wrap">${esc(x.name)}</td><td>${esc(x.type)}</td><td class="mono wrap">${esc(x.answers.filter((a) => a.type === x.type).map((a) => a.data).join(', ') || x.answers.map((a) => a.data).join(', '))}</td><td class="num">${fmt(x.left)}</td><td class="acts">${/^(A|AAAA)$/.test(x.type) && x.answers.some((a) => a.type === x.type) ? `<button type="button" class="small" data-keep="${i}">Keep</button>` : ''}</td></tr>`).join('')}</tbody></table></div>${r.total > r.entries.length ? `<p class="small muted">The first ${r.entries.length} of ${fmt(r.total)}.</p>` : ''}` : '<p class="empty">Nothing remembered.</p>';
      $$('[data-keep]').forEach((b) => { b.onclick = () => act(b, async () => { const x = r.entries[b.dataset.keep]; const z = await save('POST', 'records', { name: x.name, type: x.type, value: x.answers.filter((a) => a.type === x.type).map((a) => a.data).join(' ') }, `${x.name} stays like this now.`); done = await prove(z.added[0]); draw(); }); });
    }); };
    // other servers, rules
    $$('[data-z]').forEach((tr) => { const i = Number(tr.dataset.z); $$('[data-k]', tr).forEach((el) => { el.oninput = () => { zones[i][el.dataset.k] = el.value; }; }); $('[data-del]', tr).onclick = () => { zones.splice(i, 1); draw(); }; });
    $('#addz').onclick = () => { zones.push({ domain: '', network: '', server: '' }); draw(); const x = $$('[data-z] [data-k=domain]'); x[x.length - 1].focus(); };
    if ($('#addgw')) $('#addgw').onclick = () => { const p = cidr && cidr.split('/'); const net = p && Number(p[1]) >= 24 ? `${p[0].split('.').slice(0, 3).join('.')}.0/24` : p ? `${p[0].split('.').slice(0, 2).join('.')}.0.0/16` : ''; zones.push({ domain: gw.ip.startsWith('192.168.178.') ? 'fritz.box' : 'lan', network: net, server: gw.ip }); draw(); toast('Check the domain your router uses, then save.'); };
    $('#f').onsubmit = (e) => { e.preventDefault(); act($('#save'), async () => {
      await save('PUT', 'settings', { forwardZones: zones.filter((z) => ['domain', 'network', 'server'].some((k) => String(z[k] || '').trim())), domain: { name: $('#dname').value, expand: $('#expand').checked, local: $('#dlocal').checked }, domainNeeded: $('#needed').checked, bogusPriv: $('#bogus').checked, routerNames: $('#rnames').checked });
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
