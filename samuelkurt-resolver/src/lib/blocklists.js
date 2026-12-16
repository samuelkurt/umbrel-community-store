'use strict';
// Blocklists: download, read (hosts files, plain domain lists, simple AdBlock "||domain^" rules), merge into one
// Unbound file. A blocked name blocks its subdomains too (Unbound local zones work that way, like HaGeZi's wildcard lists).
const fs = require('node:fs');
const path = require('node:path');
const { normDomain } = require('./validate');

const MAX_BYTES = 64 * 1024 * 1024; // per list download
const MAX_DOMAINS = 1_000_000; // all lists together; each one costs Unbound a few hundred bytes of memory
const TIMEOUT_MS = 60_000;

// Names hosts files carry for the machine itself; blocking them would break the network.
const NEVER = new Set(['localhost.localdomain', 'local', 'localhost', 'broadcasthost', 'ip6-localhost', 'ip6-loopback', 'ip6-localnet',
  'ip6-mcastprefix', 'ip6-allnodes', 'ip6-allrouters', 'ip6-allhosts', '0.0.0.0']);

const HOSTS_IP = /^(0\.0\.0\.0|127\.\d+\.\d+\.\d+|::1?|::|fe80::1%lo0|255\.255\.255\.255)$/;

// Returns { domains: string[], skipped: number }
function parse(text) {
  const domains = [];
  let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('!') || line.startsWith('[')) continue;
    const hash = line.indexOf(' #');
    if (hash !== -1) line = line.slice(0, hash).trim();
    let candidates;
    if (line.startsWith('@@')) { skipped++; continue; } // AdBlock exception: not a block rule
    if (line.startsWith('||')) {
      const m = /^\|\|([^\^/$*|]+)\^(\$.*)?$/.exec(line);
      if (!m || (m[2] && !/^\$(important|all)?$/.test(m[2]))) { skipped++; continue; } // only plain domain rules
      candidates = [m[1]];
    } else {
      const parts = line.split(/\s+/);
      if (parts.length > 1 && HOSTS_IP.test(parts[0])) candidates = parts.slice(1);
      else if (parts.length === 1) candidates = [parts[0].replace(/^\*\./, '')];
      else { skipped++; continue; }
    }
    for (const c of candidates) {
      if (NEVER.has(c.toLowerCase())) continue;
      const d = normDomain(c);
      if (d) domains.push(d); else skipped++;
    }
  }
  return { domains, skipped };
}

// Download with size limit and conditional request. Returns { notModified } or { text, etag, lastModified }.
async function download(url, { etag, lastModified, fetchImpl = fetch } = {}) {
  const headers = { 'user-agent': 'home-resolver (umbrel app)', accept: 'text/plain, */*' };
  if (etag) headers['if-none-match'] = etag;
  if (lastModified) headers['if-modified-since'] = lastModified;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: ctrl.signal, redirect: 'follow' });
    if (res.status === 304) return { notModified: true };
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const len = Number(res.headers.get('content-length'));
    if (len > MAX_BYTES) throw new Error(`the list is larger than ${MAX_BYTES / 1048576} MB`);
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error(`the list is larger than ${MAX_BYTES / 1048576} MB`);
      chunks.push(chunk);
    }
    return { text: Buffer.concat(chunks).toString('utf8'), etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified') };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('the download took longer than 60 seconds');
    throw new Error(e.cause && e.cause.code ? `${e.message} (${e.cause.code})` : e.message);
  } finally {
    clearTimeout(timer);
  }
}

// Merge block lists and allow lists into what Unbound gets:
// - domains: blocked zones. A name goes when a parent is blocked too (the parent's zone covers it), when it is allowed,
//   or when it lies below an allowed name (an allowed name frees its subdomains).
// - allowZones: allowed names that sit below a blocked zone. Only these need a zone of their own ("transparent",
//   the closest zone wins); an allowlist of 100,000 names mostly costs nothing.
// exclude: names that have a zone of another kind already (reverse zones forwarded to the router).
function compile(blockSets, allowSets = [], exclude = []) {
  const all = new Set();
  for (const s of blockSets) for (const d of s) all.add(d);
  const allowed = new Set();
  for (const s of allowSets) for (const d of s) allowed.add(d);
  const excluded = new Set(exclude);
  const keep = [];
  for (const d of all) {
    if (allowed.has(d) || excluded.has(d)) continue;
    let parent = d;
    let drop = false;
    for (let i = parent.indexOf('.'); i !== -1; i = parent.indexOf('.')) {
      parent = parent.slice(i + 1);
      if (allowed.has(parent)) { drop = true; break; } // below an allowed name
      if (all.has(parent) && !excluded.has(parent)) { drop = true; break; } // covered by a blocked parent
    }
    if (!drop) keep.push(d);
  }
  const kept = new Set(keep);
  const allowZones = [];
  for (const a of allowed) {
    if (excluded.has(a)) continue;
    let parent = a;
    for (let i = parent.indexOf('.'); i !== -1; i = parent.indexOf('.')) {
      parent = parent.slice(i + 1);
      if (allowed.has(parent)) break; // the allowed parent's zone covers it
      if (kept.has(parent)) { allowZones.push(a); break; }
    }
  }
  keep.sort();
  allowZones.sort();
  return { domains: keep, allowZones, total: all.size, allowed: allowed.size, dropped: all.size - keep.length };
}

class ListStore {
  constructor(dir) { this.dir = dir; }
  file(id) { return path.join(this.dir, `${id}.txt`); }
  write(id, domains) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file(id)}.tmp`;
    fs.writeFileSync(tmp, domains.join('\n') + '\n');
    fs.renameSync(tmp, this.file(id));
  }
  read(id) {
    try { return fs.readFileSync(this.file(id), 'utf8').split('\n').filter(Boolean); } catch { return null; }
  }
  remove(id) { fs.rmSync(this.file(id), { force: true }); }
  // remove cached files of lists that are gone
  prune(ids) {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return; }
    for (const n of names) if (n.endsWith('.txt') && !ids.includes(n.slice(0, -4))) fs.rmSync(path.join(this.dir, n), { force: true });
  }
}

module.exports = { parse, download, compile, ListStore, MAX_DOMAINS, MAX_BYTES };
