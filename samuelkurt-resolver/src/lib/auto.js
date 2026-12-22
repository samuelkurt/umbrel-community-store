'use strict';
// The automatic list: names you give it (or that your devices ask most), looked up regularly and kept in
// data/dns/auto.json. The panel fills it, the engine answers from it.
const fs = require('node:fs');
const path = require('node:path');
const { normDomain, isIp } = require('./validate');
const { writeFile } = require('./lists');

const MAX_NAMES = 10000;

// Text with names and web addresses in any order -> { names, skipped }. "https://de.wikipedia.org/wiki/DNS" counts as
// de.wikipedia.org. For a plain domain its www. name comes along, because that is where most sites lead.
function namesFrom(text) {
  const out = new Set(); let skipped = 0;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    let used = false;
    for (const token of line.split(/[\s,;|"'<>]+/)) {
      if (!token || /^\d+$/.test(token)) continue; // "1,google.com": a table with ranks
      let host = token;
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token) || /[/:?]/.test(token)) { try { host = new URL(/:\/\//.test(token) ? token : `https://${token}`).hostname; } catch { continue; } }
      const n = isIp(host.replace(/^\[|\]$/g, '')) ? null : normDomain(host.replace(/^\*\./, ''));
      if (!n) continue;
      used = true;
      out.add(n);
      if (n.split('.').length === 2) out.add(`www.${n}`);
    }
    if (!used) skipped++;
  }
  return { names: [...out].slice(0, MAX_NAMES), skipped };
}

const file = (dataDir) => path.join(dataDir, 'dns', 'auto.json');
// { at, names: { "example.org": { a: [], aaaa: [], cnames: [], at } }, missing: [], failed: [] }
function read(dataDir) { try { const v = JSON.parse(fs.readFileSync(file(dataDir), 'utf8')); return v && v.names ? v : null; } catch { return null; } }
function write(dataDir, v) { writeFile(file(dataDir), JSON.stringify(v)); }

// One round. resolve(names) -> [{ name, status: 'ok'|'missing'|'failed', a, aaaa, cnames, ttl }]. What cannot be looked
// up this time keeps its last known answer; what does not exist (any more) goes. Entries looked up after `since` count
// as done. save(list so far) is called now and then, so a long round helps from the start. stop() -> true ends it early.
async function collect({ names, old, resolve, progress = () => {}, save = () => {}, stop = () => false, since = Infinity, batch = 60, every = 10000, now = Date.now }) {
  const next = { at: now(), names: {}, missing: [], failed: [] };
  const before = (old && old.names) || {};
  const todo = names.filter((n) => { if (!before[n] || before[n].at < since) return true; next.names[n] = before[n]; return false; });
  const merged = () => { const all = { ...before, ...next.names }; for (const n of next.missing) delete all[n]; return { ...next, at: old ? old.at : null, names: all }; };
  let saved = now(); let dead = 0; let done = names.length - todo.length;
  for (let i = 0; i < todo.length; i += batch) {
    if (stop()) return { ...merged(), stopped: true };
    const part = todo.slice(i, i + batch);
    let res;
    try { res = await resolve(part); } catch { res = part.map((name) => ({ name, status: 'failed' })); }
    for (const r of res) {
      if (r.status === 'ok') next.names[r.name] = { a: r.a, aaaa: r.aaaa, cnames: r.cnames, ttl: r.ttl, at: now() };
      else if (r.status === 'missing') next.missing.push(r.name);
      else { next.failed.push(r.name); if (before[r.name]) next.names[r.name] = before[r.name]; }
    }
    // nothing at all works: the internet or the engine is down, so keep what is there, with its age
    dead = res.every((r) => r.status === 'failed') ? dead + 1 : 0;
    if (dead && (i === 0 || dead === 2)) throw new Error('No name could be looked up. The last known answers stay in use.');
    done += part.length;
    progress(done);
    if (now() - saved > every && i + batch < todo.length) { saved = now(); await save(merged()); }
  }
  return next;
}

module.exports = { namesFrom, read, write, collect, MAX_NAMES };
