'use strict';
/* Lists, domains (rules), groups and devices */

const SUBS = [['auto', 'Automatic'], ['yes', 'Always'], ['no', 'Never']];
const kinds = [['block', 'Block'], ['allow', 'Allow']];

VIEWS.lists = async () => {
  let editing = null; // { id, name, kind, subdomains, groups, text }
  const status = (l) => (l.error ? `<span class="chip err">failed</span> <span class="small muted">${esc(l.error)}${l.count ? `. Still using ${fmt(l.count)} names from ${ago(l.updatedAt)}.` : ''}</span>`
    : !l.updatedAt ? '<span class="chip">not downloaded yet</span>' : `${fmt(l.count)} names <span class="small muted">· changed ${ago(l.updatedAt)}, checked ${ago(l.checkedAt)}${l.skipped ? ` · ${fmt(l.skipped)} lines not usable` : ''}</span>`);
  const draw = () => {
    const b = S.blocking;
    $('#main').innerHTML = `
      ${head('Lists', 'Names on a block list get no real answer, so ads, trackers and harmful sites cannot be reached. Names on an allow list always work.')}
      <div class="card">
        ${opt('Blocking', 'Lists, domains and services. Off: every name is answered.', switchHtml('en', b.enabled, 'Blocking'))}
        ${opt('Look for new versions', 'Downloads only what changed. New lists are fetched at once.', `<span class="row end"><select id="upd">${options([['daily', 'every day'], ['weekly', 'every week'], ['off', 'never']], b.update)}</select><select id="hour" aria-label="at">${options(Array.from({ length: 24 }, (_, i) => [i, `${String(i).padStart(2, '0')}:00`]), b.updateHour)}</select></span>`)}
        ${opt('Answer for blocked names', 'What a device gets instead of the real address.', `<select id="ans">${options([['null', '0.0.0.0 (quickest)'], ['nxdomain', 'Does not exist'], ['nodata', 'No address'], ['refused', 'Refused'], ['ip', 'An address of my own']], b.answer)}</select>`)}
        <div id="ownip" class="row spaced-s" ${b.answer === 'ip' ? '' : 'hidden'}><input type="text" id="ip4" class="grow" placeholder="IPv4 address" value="${esc(b.ip4)}"><input type="text" id="ip6" class="grow" placeholder="IPv6 address (optional)" value="${esc(b.ip6)}"><button id="saveip">Save address</button></div>
      </div>
      <div class="card">
        <div class="head tight"><h2>Lists from the internet</h2><button class="small" id="updnow" ${b.lists.length ? '' : 'disabled'}>Update now</button></div>
        ${b.lists.length ? `<table class="t"><thead><tr><th>On</th><th>List</th><th>Type</th><th>Status</th><th></th></tr></thead><tbody>${b.lists.map((l) => `<tr data-l="${l.id}">
          <td>${switchHtml(`on-${l.id}`, l.enabled, l.name)}</td><td><b>${esc(l.name)}</b><br><span class="small muted mono wrap">${esc(l.url)}</span>${l.comment && l.comment !== l.name ? `<br><span class="small">${esc(l.comment)}</span>` : ''}${S.groups.length > 1 ? `<div class="spaced-s">${groupChips('data-grp', l.groups)}</div>` : ''}</td>
          <td><select class="kind" aria-label="Type">${options(kinds, l.kind)}</select></td><td>${status(l)}</td><td class="acts"><button class="small ghost" data-del>Remove</button></td></tr>`).join('')}</tbody></table>` : '<p class="empty">No lists yet, so nothing is blocked. HaGeZi Normal is a good start: thorough, and it rarely breaks a site.</p>'}
        <h3>Suggested</h3>
        <div class="row">${CAT.lists.map((p, i) => `<button class="small" data-preset="${i}" title="${esc(p.note)}" ${b.lists.some((l) => l.url === p.url) ? 'disabled' : ''}>+ ${esc(p.name)}</button>`).join('')}</div>
        <h3>Any other list</h3>
        <form id="add" class="row"><input type="text" name="name" placeholder="Name (optional)"><input type="url" name="url" class="grow" required placeholder="https://…"><select name="kind" aria-label="Type">${options([['block', 'Block list'], ['allow', 'Allow list']], 'block')}</select><button>Add</button></form>
        <p class="small muted">Hosts files, plain domain lists and AdBlock lists (<code>||example.com^</code>) work. In a hosts file a line means exactly that name; everywhere else it includes everything below it.</p>
      </div>
      <div class="card">
        <div class="head tight"><h2>Your own lists</h2><button class="small" id="newlist">+ New list</button></div>
        ${editing ? `<form class="editor" id="editor"><div class="row"><input type="text" id="ename" class="grow" placeholder="Name of the list" value="${esc(editing.name)}" required><select id="ekind" aria-label="Type">${options([['block', 'Block list'], ['allow', 'Allow list']], editing.kind)}</select>
          <label class="row small">Also names below each entry <select id="esub">${options(SUBS, editing.subdomains)}</select></label></div>${S.groups.length > 1 ? `<div class="row small">For ${groupChips('id="egrp"', editing.groups)}</div>` : ''}
          <textarea id="etext" class="tall" spellcheck="false" placeholder="ads.example.com&#10;*.tracker.example&#10;0.0.0.0 host.example&#10;# a comment">${esc(editing.text)}</textarea>
          ${editing.samples && editing.samples.length ? `<p class="small warn-text">Not usable: ${editing.samples.map((x) => `<code>${esc(x)}</code>`).join(' ')}</p>` : ''}
          <div class="row"><label class="btnlike small">Import a file …<input type="file" id="efile" accept=".txt,.list,.hosts,.conf,.csv,text/plain"></label><span class="grow"></span><button type="button" class="ghost" id="ecancel">Cancel</button><button class="primary" id="esave">${editing.id ? 'Save list' : 'Create list'}</button></div></form>` : ''}
        ${b.custom.length ? `<table class="t"><thead><tr><th>On</th><th>List</th><th>Type</th><th class="num">Names</th><th></th></tr></thead><tbody>${b.custom.map((l) => `<tr data-c="${l.id}"><td>${switchHtml(`on-${l.id}`, l.enabled, l.name)}</td><td><b>${esc(l.name)}</b> <span class="small muted">changed ${ago(l.updatedAt)}${l.skipped ? ` · ${plural(l.skipped, 'line')} not usable` : ''}</span>${S.groups.length > 1 ? `<div class="spaced-s">${groupChips('data-grp', l.groups)}</div>` : ''}</td>
          <td><select class="kind" aria-label="Type">${options(kinds, l.kind)}</select></td><td class="num">${fmt(l.count)}</td><td class="acts"><button class="small" data-edit>Edit</button> <button class="small ghost" data-del>Delete</button></td></tr>`).join('')}</tbody></table>` : editing ? '' : '<p class="empty">For single names, <a href="#rules">Domains</a> is quicker. A list is good for many names at once.</p>'}
      </div>
      <div class="card"><h2>Is a name on a list?</h2><form id="find" class="row"><input type="search" name="q" class="grow" placeholder="part of a name, for example doubleclick" minlength="3" required><button>Search</button></form><div id="found"></div></div>`;
    wire();
  };
  const put = (path, body, text) => save('PUT', path, body, text).then(draw);
  const wire = () => {
    $('#en').onchange = (e) => act(e.target, () => put('settings', { blocking: { enabled: e.target.checked } }, e.target.checked ? 'Blocking is on.' : 'Blocking is off.'));
    $('#upd').onchange = (e) => act(e.target, () => put('settings', { blocking: { update: e.target.value } }));
    $('#hour').onchange = (e) => act(e.target, () => put('settings', { blocking: { updateHour: Number(e.target.value) } }));
    $('#ans').onchange = (e) => { if (e.target.value === 'ip') { $('#ownip').hidden = false; $('#ip4').focus(); } else act(e.target, () => put('settings', { blocking: { answer: e.target.value } })); };
    $('#saveip').onclick = (e) => act(e.target, () => put('settings', { blocking: { answer: 'ip', ip4: $('#ip4').value.trim(), ip6: $('#ip6').value.trim() } }));
    for (const [sel, path, what] of [['[data-l]', 'lists', 'l'], ['[data-c]', 'custom', 'c']]) $$(sel).forEach((tr) => {
      const id = tr.dataset[what]; const name = $('b', tr).textContent;
      $('.switch input', tr).onchange = (e) => act(e.target, () => put(`${path}/${id}`, { enabled: e.target.checked }));
      $('.kind', tr).onchange = (e) => act(e.target, () => put(`${path}/${id}`, { kind: e.target.value }));
      if ($('[data-grp]', tr)) wireChips($('[data-grp]', tr), (groups) => { save('PUT', `${path}/${id}`, { groups }).catch((e) => toast(e.message, true)); });
      $('[data-del]', tr).onclick = (e) => { if (path === 'custom' && !confirm(`Delete the list "${name}" with everything in it?`)) return; act(e.target, () => save('DELETE', `${path}/${id}`, undefined, 'Removed.').then(draw)); };
      if ($('[data-edit]', tr)) $('[data-edit]', tr).onclick = (e) => act(e.target, async () => { editing = await api('GET', `custom/${id}`); draw(); $('#etext').focus(); });
    });
    const add = async (body) => { const r = await save('POST', 'lists', body, 'List added.'); if (r.update && r.update.failed) toast('The list could not be downloaded; see its status.', true); draw(); };
    $$('[data-preset]').forEach((x) => { x.onclick = () => act(x, () => { const p = CAT.lists[x.dataset.preset]; return add({ url: p.url, name: p.name, comment: p.note }); }, 'Downloading …'); });
    $('#add').onsubmit = (e) => { e.preventDefault(); act($('button', e.target), () => add(Object.fromEntries(new FormData(e.target))), 'Downloading …'); };
    $('#updnow').onclick = (e) => act(e.target, async () => { const r = await api('POST', 'lists-update', { force: false }); await loadSettings(); toast(r.failed ? `${plural(r.failed, 'list')} could not be downloaded.` : r.changed ? 'New versions are in use.' : 'Everything is up to date.', !!r.failed); draw(); }, 'Checking …');
    $('#newlist').onclick = () => { editing = { id: null, name: '', kind: 'block', subdomains: 'auto', groups: [0], text: '' }; draw(); $('#ename').focus(); };
    $('#find').onsubmit = (e) => { e.preventDefault(); act($('button', e.target), async () => {
      const r = await api('GET', `lists-search?q=${encodeURIComponent(new FormData(e.target).get('q'))}`);
      $('#found').innerHTML = (r.rules.length ? `<h3>Domains</h3><ul class="small">${r.rules.map((x) => `<li>${x.kind === 'allow' ? 'Allowed' : 'Blocked'}: <code>${esc(x.type === 'wildcard' ? `*.${x.value}` : x.value)}</code></li>`).join('')}</ul>` : '')
        + r.lists.map((l) => `<h3>${esc(l.name)} <span class="chip ${l.kind === 'allow' ? 'ok' : 'err'}">${l.kind === 'allow' ? 'allow list' : 'block list'}${l.enabled ? '' : ', off'}</span> <span class="small muted">${plural(l.count, 'entry', 'entries')}${l.count > l.hits.length ? `, the first ${l.hits.length}` : ''}</span></h3><p class="hits mono small">${l.hits.map((h) => `<span>${esc(h[0] === '=' ? h.slice(1) : h)}</span>`).join(' ')}</p>`).join('') || '<p class="empty">On none of your lists.</p>';
    }, 'Searching …'); };
    if (editing) {
      if ($('#egrp')) wireChips($('#egrp'));
      $('#efile').onchange = async (e) => { const f = e.target.files[0]; if (!f) return; const t = await f.text(); const x = $('#etext'); x.value = x.value.trim() ? `${x.value.trimEnd()}\n# from ${f.name}\n${t}` : t; if (!$('#ename').value.trim()) $('#ename').value = f.name.replace(/\.[^.]+$/, ''); toast(`${f.name} is in the list. Save it to use it.`); };
      $('#ecancel').onclick = () => { editing = null; draw(); };
      $('#editor').onsubmit = (e) => { e.preventDefault(); act($('#esave'), async () => {
        const body = { name: $('#ename').value, kind: $('#ekind').value, subdomains: $('#esub').value, groups: $('#egrp') ? chosen($('#egrp')) : [0], text: $('#etext').value };
        const r = editing.id ? await save('PUT', `custom/${editing.id}`, body, 'List saved.') : await save('POST', 'custom', body, 'List created.');
        const l = S.blocking.custom.find((c) => c.id === (editing.id || r.id));
        if (l && l.skipped) { editing = await api('GET', `custom/${l.id}`); toast(`${plural(l.skipped, 'line')} could not be used; see below the text.`, true); } else editing = null;
        draw();
      }, 'Saving …'); };
    }
  };
  draw();
};

/* ---------------------------------------------------------------- domains */

VIEWS.rules = async () => {
  let filter = '';
  const TYPE = { exact: 'this name', wildcard: 'and everything below', regex: 'regex' };
  const draw = () => {
    const list = S.rules.filter((r) => !filter || r.value.includes(filter) || (r.comment || '').toLowerCase().includes(filter)).reverse();
    $('#main').innerHTML = `
      ${head('Domains', 'Single names and patterns to allow or block. They win over every list; "allow" wins over "block".')}
      <form id="add" class="card">
        <div class="row"><select name="kind" aria-label="What to do">${options([['deny', 'Block'], ['allow', 'Allow']], 'deny')}</select><textarea name="value" class="grow oneline" rows="1" required placeholder="example.com" spellcheck="false" aria-label="Name or pattern"></textarea><select name="type" aria-label="Match">${options([['wildcard', 'the name and everything below it'], ['exact', 'exactly this name'], ['regex', 'regular expression']], 'wildcard')}</select></div>
        <div class="row spaced-s"><input type="text" name="comment" class="grow" placeholder="Note (optional)">${S.groups.length > 1 ? `<span class="small">For</span>${groupChips('id="ngrp"', [0])}` : ''}<button class="primary">Add</button></div>
        <details class="small spaced-s"><summary>About regular expressions</summary><p>As in Pi-hole: <code>(\\.|^)ads[0-9]*\\.</code> matches anywhere in the name, upper and lower case do not matter. Options after a semicolon: <code>;querytype=AAAA</code> or <code>;querytype=!HTTPS</code> (only, or all but, these record types), <code>;invert</code> (names that do <i>not</i> match), <code>;reply=nxdomain</code> (also <code>nodata</code>, <code>refused</code>, or an address). You can paste several, one per line.</p></details>
      </form>
      <div class="card">
        <div class="head tight"><h2>${plural(S.rules.length, 'rule')}</h2>${S.rules.length > 8 ? `<input type="search" id="flt" placeholder="Filter" value="${esc(filter)}">` : ''}</div>
        ${list.length ? `<table class="t"><thead><tr><th>On</th><th></th><th>Name or pattern</th><th></th></tr></thead><tbody>${list.map((r) => `<tr data-r="${r.id}"><td>${switchHtml(`r-${r.id}`, r.enabled, r.value)}</td><td><span class="chip ${r.kind === 'allow' ? 'ok' : 'err'}">${r.kind === 'allow' ? 'allow' : 'block'}</span></td>
          <td><span class="mono">${esc(r.value)}</span> <span class="small muted">${TYPE[r.type]}</span>${r.comment ? `<br><span class="small">${esc(r.comment)}</span>` : ''}${S.groups.length > 1 ? `<div class="spaced-s">${groupChips('data-grp', r.groups)}</div>` : ''}</td><td class="acts"><button class="small" data-flip>${r.kind === 'allow' ? 'Block instead' : 'Allow instead'}</button> <button class="small ghost" data-del>Remove</button></td></tr>`).join('')}</tbody></table>` : `<p class="empty">${filter ? 'No rule matches.' : 'No rules yet. You can also add them from the <a href="#log">query log</a>.'}</p>`}
      </div>`;
    if ($('#ngrp')) wireChips($('#ngrp'));
    $('#add [name=value]').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#add').requestSubmit(); } };
    $('#add').onsubmit = (e) => { e.preventDefault(); const d = Object.fromEntries(new FormData(e.target)); act($('.primary', e.target), () => save('POST', 'rules', { ...d, groups: $('#ngrp') ? chosen($('#ngrp')) : [0] }, d.kind === 'allow' ? 'Allowed.' : 'Blocked.').then(draw)); };
    if ($('#flt')) $('#flt').oninput = (e) => { filter = e.target.value.toLowerCase(); const at = e.target.selectionStart; draw(); const n = $('#flt'); if (n) { n.focus(); n.setSelectionRange(at, at); } };
    $$('[data-r]').forEach((tr) => {
      const id = tr.dataset.r; const r = S.rules.find((x) => x.id === id);
      $('.switch input', tr).onchange = (e) => act(e.target, () => save('PUT', `rules/${id}`, { enabled: e.target.checked }));
      if ($('[data-grp]', tr)) wireChips($('[data-grp]', tr), (groups) => { save('PUT', `rules/${id}`, { groups }).catch((e) => toast(e.message, true)); });
      $('[data-flip]', tr).onclick = (e) => act(e.target, () => save('PUT', `rules/${id}`, { kind: r.kind === 'allow' ? 'deny' : 'allow' }).then(draw));
      $('[data-del]', tr).onclick = (e) => act(e.target, () => save('DELETE', `rules/${id}`, undefined, 'Removed.').then(draw));
    });
  };
  draw();
};

/* ---------------------------------------------------------------- groups and devices */

VIEWS.groups = async (q) => {
  const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const ORDER = [1, 2, 3, 4, 5, 6, 0];
  let open = q.group ? Number(q.group) : null;
  let net = null;
  const used = (id) => ({ d: S.clients.filter((c) => c.groups.includes(id)).length, l: [...S.blocking.lists, ...S.blocking.custom].filter((l) => l.enabled && l.groups.includes(id)).length, r: S.rules.filter((r) => r.enabled && r.groups.includes(id)).length });
  const window1 = (w) => `<div class="win row" data-win>${ORDER.map((d) => `<button type="button" class="gchip${w.days.includes(d) ? ' on' : ''}" data-d="${d}">${DAYS[d]}</button>`).join('')}<input type="time" value="${esc(w.from)}" aria-label="from"> to <input type="time" value="${esc(w.to)}" aria-label="to"><select aria-label="What happens">${options([['offline', 'no internet'], ['services', 'services above blocked'], ['pause', 'no blocking']], w.action)}</select><button type="button" class="small ghost" data-rmwin>Remove</button></div>`;
  const editor = (g) => `<form class="editor" data-edit="${g.id}">
      <div class="row"><input type="text" name="name" class="grow" value="${esc(g.name)}" required aria-label="Name"><input type="text" name="comment" class="grow" value="${esc(g.comment)}" placeholder="Note" aria-label="Note"></div>
      ${opt('Safe search', 'Google, YouTube, Bing, DuckDuckGo, Brave, Ecosia, Qwant and Pixabay only show results suitable for children.', switchHtml('ss', g.safeSearch, 'Safe search'))}
      <h3>Blocked services</h3><div class="checks">${CAT.services.map((s) => `<label><input type="checkbox" name="svc" value="${s.id}" ${g.services.includes(s.id) ? 'checked' : ''}> ${esc(s.name)}</label>`).join('')}</div>
      <h3>Times</h3><p class="small muted">"No internet" stops every lookup of these devices except names at home. With "services above blocked", the services are only blocked at these times. Times are in ${esc(S.timezone || 'UTC')}.</p>
      <div id="wins">${g.schedule.map(window1).join('')}</div><button type="button" class="small" id="addwin">+ Add a time</button>
      <details class="spaced"${g.upstream.length ? ' open' : ''}><summary>DNS servers of its own</summary><p class="small muted">These devices ask these servers instead of the resolver, for example a filtering one for children. One per line, like <code>https://family.cloudflare-dns.com/dns-query@1.1.1.3</code>. DNSSEC is then up to that server.</p><textarea name="upstream" spellcheck="false">${esc(g.upstream.join('\n'))}</textarea></details>
      <div class="row spaced"><span class="grow"></span><button type="button" class="ghost" data-cancel>Close</button><button class="primary">Save group</button></div></form>`;
  const draw = () => {
    const known = net ? net.devices.filter((d) => !d.match && !d.router && (d.queries || d.online)).slice(0, 40) : [];
    $('#main').innerHTML = `
      ${head('Groups and devices', 'Different rules for different devices. A device in several groups gets everything from all of them; a device you did not assign is in "Default".')}
      <div class="card"><div class="head tight"><h2>Groups</h2><button class="small" id="newg">+ New group</button></div>
        <table class="t"><thead><tr><th>On</th><th>Group</th><th>Contains</th><th></th></tr></thead><tbody>${S.groups.map((g) => { const u = used(g.id); const extra = [g.safeSearch && 'safe search', g.services.length && plural(g.services.length, 'service'), g.schedule.length && plural(g.schedule.length, 'time'), g.upstream.length && 'own DNS servers'].filter(Boolean); return `<tr data-g="${g.id}"><td>${switchHtml(`g-${g.id}`, g.enabled, g.name)}</td><td><b>${esc(g.name)}</b>${g.comment ? `<br><span class="small muted">${esc(g.comment)}</span>` : ''}</td>
          <td class="small">${g.id === 0 ? 'all other devices' : plural(u.d, 'device')}, ${plural(u.l, 'list')}, ${plural(u.r, 'rule')}${extra.length ? `<br>${extra.join(', ')}` : ''}</td><td class="acts"><button class="small" data-open>${open === g.id ? 'Close' : 'Edit'}</button>${g.id ? ' <button class="small ghost" data-del>Delete</button>' : ''}</td></tr>${open === g.id ? `<tr class="detail"><td colspan="4">${editor(g)}</td></tr>` : ''}`; }).join('')}</tbody></table>
        <p class="small muted">What a group blocks, you choose on the pages <a href="#lists">Lists</a> and <a href="#rules">Domains</a>: as soon as there is a second group, each entry shows which groups it is for.</p></div>
      <div class="card"><h2>Assigned devices</h2>
        ${S.clients.length ? `<table class="t"><thead><tr><th>Device</th><th>Groups</th><th></th></tr></thead><tbody>${S.clients.map((c) => `<tr data-c="${esc(c.match)}"><td><b>${esc(c.name || c.match)}</b>${c.name ? ` <span class="small muted mono">${esc(c.match)}</span>` : ''}${c.comment ? `<br><span class="small">${esc(c.comment)}</span>` : ''}</td><td>${groupChips('data-grp', c.groups) || 'Default'}</td><td class="acts"><button class="small" data-ren>Rename</button> <button class="small ghost" data-del>Remove</button></td></tr>`).join('')}</tbody></table>` : '<p class="empty">None yet: every device follows "Default".</p>'}
        <h3>Add a device</h3>
        <form id="addc" class="row"><input type="text" name="match" class="grow" required placeholder="IP address, network (192.168.1.0/28), MAC address or device name" list="seen" value="${esc(q.add || '')}"><datalist id="seen">${known.map((d) => `<option value="${esc(d.mac || d.ips[0])}">${esc(d.name || d.ips[0])}</option>`).join('')}</datalist><input type="text" name="name" placeholder="Name (optional)" value="${esc(q.name || '')}">${groupChips('id="cgrp"', [S.groups.length > 1 ? S.groups[1].id : 0])}<button>Add</button></form>
        <p class="small muted">The MAC address is best: phones change their IPv6 address all the time. Many phones also use a different MAC address per Wi-Fi network; that one stays the same at home.</p>
        ${known.length ? `<h3>Seen on your network</h3><table class="t"><tbody>${known.map((d, i) => `<tr><td>${esc(d.name || d.ips[0])}</td><td class="small muted mono">${esc([d.mac, d.ips.find((x) => !x.includes(':')) || d.ips[0]].filter(Boolean).join(' · '))}</td><td class="acts"><button class="small" data-use="${i}">Assign</button></td></tr>`).join('')}</tbody></table>` : ''}
      </div>`;
    $('#newg').onclick = (e) => { const name = prompt('Name of the group, for example "Children" or "Work"'); if (name) act(e.target, async () => { await save('POST', 'groups', { name }, 'Group created.'); open = S.groups[S.groups.length - 1].id; draw(); }); };
    $$('tr[data-g]').forEach((tr) => {
      const id = Number(tr.dataset.g);
      $('.switch input', tr).onchange = (e) => act(e.target, () => save('PUT', `groups/${id}`, { enabled: e.target.checked }));
      $('[data-open]', tr).onclick = () => { open = open === id ? null : id; draw(); };
      if ($('[data-del]', tr)) $('[data-del]', tr).onclick = (e) => { if (confirm(`Delete this group? Its devices go back to "Default".`)) act(e.target, () => save('DELETE', `groups/${id}`, undefined, 'Group deleted.').then(() => { open = null; draw(); })); };
    });
    const f = $('form[data-edit]');
    if (f) {
      const wins = () => { $$('[data-win]', f).forEach((w) => { $$('[data-d]', w).forEach((b) => { b.onclick = () => b.classList.toggle('on'); }); $('[data-rmwin]', w).onclick = () => w.remove(); }); };
      wins();
      $('#addwin').onclick = () => { $('#wins').insertAdjacentHTML('beforeend', window1({ days: [1, 2, 3, 4, 0], from: '21:00', to: '06:30', action: 'offline' })); wins(); };
      $('[data-cancel]', f).onclick = () => { open = null; draw(); };
      f.onsubmit = (e) => { e.preventDefault(); act($('.primary', f), () => save('PUT', `groups/${f.dataset.edit}`, {
        name: f.elements.name.value, comment: f.elements.comment.value, safeSearch: $('#ss').checked, services: $$('[name=svc]:checked', f).map((x) => x.value), upstream: f.elements.upstream.value.split('\n'),
        schedule: $$('[data-win]', f).map((w) => ({ days: $$('.gchip.on', w).map((b) => Number(b.dataset.d)), from: $$('input', w)[0].value, to: $$('input', w)[1].value, action: $('select', w).value })),
      }, 'Group saved.').then(() => { open = null; draw(); })); };
    }
    $$('tr[data-c]').forEach((tr) => {
      const c = S.clients.find((x) => x.match === tr.dataset.c);
      if ($('[data-grp]', tr)) wireChips($('[data-grp]', tr), (groups) => { save('POST', 'clients', { ...c, old: c.match, groups }).catch((e) => toast(e.message, true)); });
      $('[data-ren]', tr).onclick = (e) => { const name = prompt('Name of the device', c.name); if (name !== null) act(e.target, () => save('POST', 'clients', { ...c, old: c.match, name }).then(draw)); };
      $('[data-del]', tr).onclick = (e) => act(e.target, () => save('POST', 'clients-remove', { match: c.match }, 'Removed.').then(draw));
    });
    if ($('#cgrp')) wireChips($('#cgrp'));
    const add = (match, name) => save('POST', 'clients', { match, name, groups: $('#cgrp') ? chosen($('#cgrp')) : [0] }, 'Device added.').then(() => { if (net) for (const d of net.devices) if (d.mac === match || d.ips.includes(match)) d.match = match; draw(); });
    $('#addc').onsubmit = (e) => { e.preventDefault(); act($('button:not(.gchip)', e.target), () => add(e.target.elements.match.value, e.target.elements.name.value)); };
    $$('[data-use]').forEach((b) => { b.onclick = () => { const d = known[b.dataset.use]; act(b, () => add(d.mac || d.ips[0], d.name ? d.name.split('.')[0] : '')); }; });
  };
  draw();
  api('GET', 'network').then((n) => { net = n; if (location.hash.startsWith('#groups') && !$('form[data-edit]')) draw(); }).catch(() => {});
};
