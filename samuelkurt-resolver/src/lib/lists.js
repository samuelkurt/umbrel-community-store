'use strict';
// Block and allow lists: reading the usual formats, downloading, and the files the engine loads.
// Stored form, one entry per line: "example.com" covers its subdomains, "=example.com" means exactly this name.
const fs = require('node:fs');
const path = require('node:path');
const { normDomain } = require('./validate');

const MAX_BYTES = 128 * 1024 * 1024;
const TIMEOUT_MS = 90_000;

// Names hosts files carry for the machine itself; blocking them would break the network.
const NEVER = new Set(['localhost.localdomain', 'local', 'localhost', 'broadcasthost', 'ip6-localhost', 'ip6-loopback', 'ip6-localnet',
  'ip6-mcastprefix', 'ip6-allnodes', 'ip6-allrouters', 'ip6-allhosts', '0.0.0.0']);
const HOSTS_IP = /^(0\.0\.0\.0|127\.\d+\.\d+\.\d+|::1?|fe80::1%lo0|ff0\d::\d|255\.255\.255\.255)$/;

// subdomains: 'auto' (hosts-file lines mean exactly that name, everything else covers subdomains), 'yes', 'no'
// -> { entries: string[] (stored form, no duplicates), skipped, samples }
function parse(text, { subdomains = 'auto', kind = 'block' } = {}) {
  const entries = new Set();
  let skipped = 0;
  const samples = [];
  const skip = (l) => { skipped++; if (samples.length < 5) samples.push(l.slice(0, 80)); };
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line[0] === '#' || line[0] === '!' || line[0] === '[') continue;
    const hash = line.search(/\s#/);
    if (hash !== -1) line = line.slice(0, hash).trim();
    if (line.startsWith('@@')) {
      if (kind !== 'allow') { skip(line); continue; } // an exception inside a block list
      line = line.slice(2);
    }
    let names; let exact = false;
    if (line.startsWith('||')) {
      const m = /^\|\|([^\^/$*|]+)\^(\$(important|all)?)?$/.exec(line);
      if (!m) { skip(line); continue; } // rules for paths or page elements mean nothing to DNS
      names = [m[1]];
    } else {
      const parts = line.split(/\s+/);
      if (parts.length > 1 && HOSTS_IP.test(parts[0])) { names = parts.slice(1); exact = true; }
      else if (parts.length === 1) names = [parts[0].replace(/^\*?\./, '')];
      else { skip(line); continue; }
    }
    for (const n of names) {
      if (NEVER.has(n.toLowerCase())) continue;
      const d = normDomain(n);
      if (!d) { skip(n); continue; }
      entries.add(subdomains === 'yes' || (subdomains === 'auto' && !exact) ? d : `=${d}`);
    }
  }
  return { entries: [...entries], skipped, samples };
}

// Download with size limit and conditional request. { notModified } or { text, etag, lastModified }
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
    const tooBig = () => new Error(`the list is larger than ${MAX_BYTES / 1048576} MB`);
    if (Number(res.headers.get('content-length')) > MAX_BYTES) throw tooBig();
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > MAX_BYTES) throw tooBig();
      chunks.push(chunk);
    }
    return { text: Buffer.concat(chunks).toString('utf8'), etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified') };
  } catch (e) {
    if (e.name === 'AbortError') throw new Error(`the download took longer than ${TIMEOUT_MS / 1000} seconds`);
    throw new Error(e.cause && e.cause.code ? `${e.message} (${e.cause.code})` : e.message);
  } finally { clearTimeout(timer); }
}

function writeFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

// data/blocklists/<id>.txt: ready for the engine. data/custom/<id>.txt: your own lists as you wrote them.
class ListStore {
  constructor(dataDir) { this.dir = path.join(dataDir, 'blocklists'); this.customDir = path.join(dataDir, 'custom'); this.dnsDir = path.join(dataDir, 'dns'); }
  file(id) { return path.join(this.dir, `${id}.txt`); }
  has(id) { return fs.existsSync(this.file(id)); }
  write(id, entries) { writeFile(this.file(id), entries.length ? `${entries.join('\n')}\n` : ''); }
  read(id) { try { return fs.readFileSync(this.file(id), 'latin1').split('\n').filter(Boolean); } catch { return null; } }
  readCustom(id) { try { return fs.readFileSync(path.join(this.customDir, `${id}.txt`), 'utf8'); } catch { return ''; } }
  // saves the text and its compiled form; returns { count, skipped, samples }
  writeCustom(id, text, opts) {
    const p = parse(text, opts);
    writeFile(path.join(this.customDir, `${id}.txt`), text);
    this.write(id, p.entries);
    return { count: p.entries.length, skipped: p.skipped, samples: p.samples };
  }
  // data/dns/<id>.txt: your DNS lists (name and answer), as you wrote them
  dnsFile(id) { return path.join(this.dnsDir, `${id}.txt`); }
  readDns(id) { try { return fs.readFileSync(this.dnsFile(id), 'utf8'); } catch { return ''; } }
  writeDns(id, text) { writeFile(this.dnsFile(id), text); }
  removeDns(id) { fs.rmSync(this.dnsFile(id), { force: true }); }
  remove(id) { fs.rmSync(this.file(id), { force: true }); fs.rmSync(path.join(this.customDir, `${id}.txt`), { force: true }); }
  // drop files of lists that are gone
  prune(ids) {
    const keep = new Set(ids);
    for (const dir of [this.dir, this.customDir]) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names) if (n.endsWith('.txt') && !keep.has(n.slice(0, -4))) fs.rmSync(path.join(dir, n), { force: true });
    }
  }
}

module.exports = { parse, download, ListStore, writeFile };
