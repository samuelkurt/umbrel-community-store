'use strict';
// Popular websites as a source of names nobody at home has asked for yet. Data: Chrome User Experience Report (Google,
// CC BY 4.0), prepared monthly by zakird/crux-top-lists (world) and InternetHealthReport/crux-top-lists-country.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream');
const { normDomain } = require('./validate');
const { writeFile } = require('./lists');

const WORLD = 'https://raw.githubusercontent.com/zakird/crux-top-lists/main/data/global/current.csv.gz';
const BY_COUNTRY = 'https://raw.githubusercontent.com/InternetHealthReport/crux-top-lists-country/main';
const FILTER = ['nsfw', 'gambling'].map((n) => `https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/${n}-onlydomains.txt`);
const WORDS = /porn|xxx|xvideo|xnxx|xhamster|hentai|sexcam|camsex|erotik|casino/;
const COUNTRIES = 'ad ae af ag al am ao ar at au az ba bb bd be bf bg bh bi bj bn bo br bs bt bw by bz ca cd cf cg ch ci cl cm cn co cr cu cv cy cz de dj dk dm do dz ec ee eg er es et fi fj fr ga gb gd ge gf gg gh gi gl gm gn gp gq gr gt gu gw gy hk hn hr ht hu id ie il im in iq ir is it je jm jo jp ke kg kh km kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mg mk ml mm mn mo mq mr mt mu mv mw mx my mz na nc ne ng ni nl no np nz om pa pe pf pg ph pk pl pr ps pt py qa re ro rs ru rw sa sc sd se sg si sk sl sm sn so sr ss sv sy sz td tg th tj tl tm tn to tr tt tw tz ua ug us uy uz vc ve vi vn ws xk ye yt za zm zw'.split(' ');

const MAX = 5000;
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
const parents = (n) => { const out = []; for (let d = n; d.includes('.'); d = d.slice(d.indexOf('.') + 1)) out.push(d); return out; };

// open(url, { headers }) -> { ok, status, headers, body }, like lib/fetcher. -> up to `max` names, most visited first
async function load({ country, open, max = MAX, now = new Date() }) {
  const get = async (url) => { const r = await open(url, { headers: { 'accept-encoding': 'gzip' } }); if (!r.ok) { r.body.resume(); throw Object.assign(new Error(`the server answers with error ${r.status}`), { status: r.status }); } return r; };
  let res;
  if (country === 'world') res = await get(WORLD);
  for (let back = 0; !res; back++) { // one file per month, and this month's may not be out yet
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    try { res = await get(`${BY_COUNTRY}/data/country/${country}/${d.toISOString().slice(0, 7).replace('-', '')}.csv.gz`); } catch (e) { if (e.status !== 404 || back === 5) throw e; }
  }
  // "https://www.example.org,1000" per line, sorted by rank. A few more than needed, because the filter takes some away.
  const found = new Set();
  for await (const line of lines(res, true)) {
    const m = /^https?:\/\/([^,/:]+)[^,]*,\d+\s*$/.exec(line);
    const n = m && normDomain(m[1]);
    if (n && !WORDS.test(n)) found.add(n);
    if (found.size >= max * 1.5) break;
  }
  const candidates = new Set([...found].flatMap(parents)); const bad = new Set();
  await Promise.all(FILTER.map(async (url) => { try { for await (const l of lines(await get(url))) { const d = l.trim(); if (candidates.has(d)) bad.add(d); } } catch { /* without this list the words above still count */ } }));
  const names = [...found].filter((n) => !parents(n).some((d) => bad.has(d))).slice(0, max);
  if (!names.length) throw new Error('the list is empty');
  return names;
}

// The list from the disk; downloaded when it is missing, of another country or older than a week. -> { names, error }
async function names({ dataDir, country, open, now = Date.now() }) {
  const file = path.join(dataDir, 'dns', 'popular.json');
  let v = null; try { v = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* not there yet */ }
  if (!v || v.country !== country || !Array.isArray(v.names)) v = null;
  if (v && now - v.at < 7 * 864e5) return { names: v.names, error: null };
  try {
    const list = await load({ country, open });
    writeFile(file, JSON.stringify({ country, at: now, names: list }));
    return { names: list, error: null };
  } catch (e) { return { names: v ? v.names : [], error: `The list of popular websites could not be downloaded: ${e.message}` }; }
}

module.exports = { names, load, countryOf, COUNTRIES };
