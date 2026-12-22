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

// One round. resolve(names) -> [{ name, status: 'ok'|'missing'|'failed', a, aaaa, cnames }]. What cannot be looked up
// this time keeps its last known answer; what does not exist (any more) goes.
async function collect({ names, old, resolve, progress = () => {}, batch = 60, now = Date.now }) {
  const next = { at: now(), names: {}, missing: [], failed: [] };
  for (let i = 0; i < names.length; i += batch) {
    const part = names.slice(i, i + batch);
    let res;
    try { res = await resolve(part); } catch { res = part.map((name) => ({ name, status: 'failed' })); }
    for (const r of res) {
      const before = old && old.names[r.name];
      if (r.status === 'ok') next.names[r.name] = { a: r.a, aaaa: r.aaaa, cnames: r.cnames, at: now() };
      else if (r.status === 'missing') next.missing.push(r.name);
      else { next.failed.push(r.name); if (before) next.names[r.name] = before; }
    }
    progress(Math.min(names.length, i + batch), names.length);
  }
  return next;
}

module.exports = { namesFrom, read, write, collect, MAX_NAMES };
