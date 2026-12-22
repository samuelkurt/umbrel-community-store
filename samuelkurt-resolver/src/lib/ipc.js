'use strict';
// How the panel (its own container, without the home network) talks to the engine: HTTP over a unix socket in the shared
// data folder. No port, so nothing on the network can reach it.
const http = require('node:http');
const fs = require('node:fs');

const MAX = 8 * 1024 * 1024;
function body(req, limit = MAX) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(Object.assign(new Error('Too much data'), { status: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { if (!size) { resolve({}); return; } try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(Object.assign(new Error('Not valid JSON'), { status: 400 })); } });
    req.on('error', reject);
  });
}

// routes: { "GET /state": async (args) => value }
function serve(socket, routes) {
  const s = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      const h = routes[`${req.method} ${url.pathname}`];
      if (!h) throw Object.assign(new Error('Unknown call'), { status: 404 });
      const v = await h(req.method === 'GET' ? Object.fromEntries(url.searchParams) : await body(req));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(v ?? {}));
    } catch (e) {
      if (!e.status) console.error(`${req.method} ${url.pathname}: ${e.stack}`);
      res.writeHead(e.status || 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
  fs.rmSync(socket, { force: true }); // left over from the last run
  s.listen(socket);
  return s;
}

function call(socket, method, path, data, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const down = () => Object.assign(new Error('The DNS engine is not running. Look at the app\'s log on the Umbrel.'), { status: 503, code: 'ENGINE_DOWN' });
    const req = http.request({ socketPath: socket, method, path, headers: { 'content-type': 'application/json' }, timeout }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let v; try { v = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { reject(new Error('The DNS engine sent an unreadable answer')); return; }
        if (res.statusCode === 200) resolve(v); else reject(Object.assign(new Error(v.error), { status: res.statusCode }));
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('The DNS engine did not answer in time'), { status: 504 })));
    req.on('error', (e) => reject(['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(e.code) ? down() : e));
    req.end(data === undefined ? undefined : JSON.stringify(data));
  });
}

module.exports = { serve, call, body };
