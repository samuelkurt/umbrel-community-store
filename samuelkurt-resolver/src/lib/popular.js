'use strict';
// Popular websites as a source of names nobody at home has asked for yet. Data: Chrome User Experience Report (Google,
// CC BY 4.0), prepared monthly by zakird/crux-top-lists (world) and InternetHealthReport/crux-top-lists-country.
const zlib = require('node:zlib');
const { pipeline } = require('node:stream');
const { normDomain } = require('./validate');

const WORLD = 'https://raw.githubusercontent.com/zakird/crux-top-lists/main/data/global/current.csv.gz';
const BY_COUNTRY = 'https://raw.githubusercontent.com/InternetHealthReport/crux-top-lists-country/main';
const FILTER = ['nsfw', 'gambling'].map((n) => `https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/${n}-onlydomains.txt`);
const WORDS = /porn|xxx|xvideo|xnxx|xhamster|hentai|sexcam|camsex|erotik|casino/;
const COUNTRIES = 'ad ae af ag al am ao ar at au az ba bb bd be bf bg bh bi bj bn bo br bs bt bw by bz ca cd cf cg ch ci cl cm cn co cr cu cv cy cz de dj dk dm do dz ec ee eg er es et fi fj fr ga gb gd ge gf gg gh gi gl gm gn gp gq gr gt gu gw gy hk hn hr ht hu id ie il im in iq ir is it je jm jo jp ke kg kh km kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mg mk ml mm mn mo mq mr mt mu mv mw mx my mz na nc ne ng ni nl no np nz om pa pe pf pg ph pk pl pr ps pt py qa re ro rs ru rw sa sc sd se sg si sk sl sm sn so sr ss sv sy sz td tg th tj tl tm tn to tr tt tw tz ua ug us uy uz vc ve vi vn ws xk ye yt za zm zw'.split(' ');

const MAX = 1000000; // so many are in each list
// time zones that were renamed; the country data knows the old names
const RENAMED = { 'Asia/Kolkata': 'Asia/Calcutta', 'Asia/Ho_Chi_Minh': 'Asia/Saigon', 'Asia/Kathmandu': 'Asia/Katmandu', 'Asia/Yangon': 'Asia/Rangoon', 'Europe/Kyiv': 'Europe/Kiev', 'Atlantic/Faroe': 'Atlantic/Faeroe', 'America/Nuuk': 'America/Godthab', 'Africa/Asmara': 'Africa/Asmera', 'America/Indiana/Indianapolis': 'America/Indianapolis', 'America/Kentucky/Louisville': 'America/Louisville' };

// The country a time zone belongs to: "Europe/Berlin" -> "de"
function countryOf(timezone) {
  const zones = [timezone, RENAMED[timezone], String(timezone).replace('/Argentina/', '/')];
  for (const c of COUNTRIES) {
    try { const l = new Intl.Locale(`und-${c.toUpperCase()}`); if ((l.getTimeZones ? l.getTimeZones() : l.timeZones || []).some((z) => zones.includes(z))) return c; } catch { /* unknown region */ }
  }
  return 'world';
}

// Text line by line, without ever holding the whole file. Leaving the loop early ends the download too.
async function* lines(res, gz) {
  const body = gz || /gzip/.test(res.headers.get('content-encoding') || '') ? pipeline(res.body, zlib.createGunzip(), () => {}) : res.body;
  let rest = '';
  for await (const chunk of body) {
    const parts = (rest + chunk.toString('latin1')).split('\n');
    rest = parts.pop();
    yield* parts;
  }
  if (rest) yield rest;
}
// A million names as numbers: 16 MB instead of 200. Two of them sharing a number is as good as impossible (53 bits).
class NameSet {
  constructor() { this.slots = new Float64Array(1 << 16); this.size = 0; }
  static hash(s) {
    let a = 0xdeadbeef; let b = 0x41c6ce57;
    for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
    a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909); b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
    return 4294967296 * (2097151 & b) + (a >>> 0) + 1;
  }
  place(h) { const m = this.slots.length - 1; let i = (h % 4294967291) & m; while (this.slots[i] && this.slots[i] !== h) i = (i + 1) & m; return i; }
  add(s) {
    if (this.size * 2 >= this.slots.length) { const old = this.slots; this.slots = new Float64Array(old.length * 2); for (const h of old) if (h) this.slots[this.place(h)] = h; }
    const h = NameSet.hash(s); const i = this.place(h); if (!this.slots[i]) { this.slots[i] = h; this.size++; }
  }
  has(s) { return this.slots[this.place(NameSet.hash(s))] !== 0; }
}

// One list: "https://www.example.org,1000" per line, sorted by rank. Yields names without those in `bad`.
async function* read(res, bad, exact) {
  const seen = exact ? new NameSet() : null; // http and https of the same site; in a whole list the database sorts that out
  for await (const line of lines(res, true)) {
    const m = /^https?:\/\/([^,/:]+)[^,]*,\d+\s*$/.exec(line);
    const n = m && normDomain(m[1]);
    if (!n || WORDS.test(n) || (seen && seen.has(n))) continue;
    let ok = true;
    for (let d = n; ok && d.includes('.'); d = d.slice(d.indexOf('.') + 1)) ok = !bad.has(d);
    if (!ok) continue;
    if (seen) seen.add(n);
    yield n;
  }
}

// open(url, { headers }) -> { ok, status, headers, body }, like lib/fetcher. countries: "de", "world", ... Yields
// [name, place] for up to `max` names of each list: first all first places, then all second places, and so on. A name on
// several lists comes several times. All lists or none: when one cannot be downloaded, this throws.
async function* names({ countries, open, max = MAX, now = new Date() }) {
  const get = async (url) => { const r = await open(url, { headers: { 'accept-encoding': 'gzip' } }); if (!r.ok) { r.body.resume(); throw Object.assign(new Error(`the server answers with error ${r.status}`), { status: r.status }); } return r; };
  const bad = new NameSet();
  await Promise.all(FILTER.map(async (url) => { try { for await (const l of lines(await get(url))) if (l && l[0] !== '#') bad.add(l.trim()); } catch { /* without this list the words above still count */ } }));
  const download = async (country) => {
    if (country === 'world') return get(WORLD);
    for (let back = 0; ; back++) { // one file per month, and this month's may not be out yet
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
      try { return await get(`${BY_COUNTRY}/data/country/${country}/${d.toISOString().slice(0, 7).replace('-', '')}.csv.gz`); } catch (e) { if (e.status !== 404 || back === 5) throw e; }
    }
  };
  const got = await Promise.allSettled(countries.map(download));
  try {
    got.forEach((r, i) => { if (r.reason) throw new Error(countries.length > 1 ? `${countries[i]}: ${r.reason.message}` : r.reason.message); });
    const readers = got.map((r) => read(r.value, bad, max <= 100000));
    for (let place = 0; place < max && readers.length; place++) {
      for (let i = 0; i < readers.length; i++) {
        const r = await readers[i].next();
        if (r.done) readers.splice(i--, 1); else yield [r.value, place];
      }
    }
  } finally { for (const r of got) if (r.value) r.value.body.destroy(); } // enough read: the rest is not downloaded
}

module.exports = { names, countryOf, COUNTRIES, MAX, NameSet };
