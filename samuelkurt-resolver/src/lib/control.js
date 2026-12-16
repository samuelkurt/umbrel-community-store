'use strict';
// Talks to Unbound's remote control over its unix socket, the way unbound-control does it (control-use-cert: no):
// send "UBCT1 <command>\n", read until Unbound closes the connection. An answer starting with "error" is a failure.
const net = require('node:net');

class ControlError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

function control(socketPath, command, { timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    const chunks = [];
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new ControlError(`Unbound did not answer "${command}" in time`, 'TIMEOUT')), timeout);
    sock.on('connect', () => sock.write(`UBCT1  ${command}\n`));
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (/^error/.test(text)) finish(new ControlError(text.trim(), 'UNBOUND'));
      else finish(null, text);
    });
    sock.on('error', (e) => {
      const down = ['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(e.code);
      finish(new ControlError(down ? 'Unbound is not running' : e.message, down ? 'DOWN' : e.code));
    });
  });
}

// "name=value" lines into an object of numbers
function parseStats(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const v = Number(line.slice(i + 1));
    if (Number.isFinite(v)) out[line.slice(0, i)] = v;
  }
  return out;
}

// "version: 1.26.3\nverbosity: 1\n...\nuptime: 123 seconds\n...unbound (pid 1) is running..."
function parseStatus(text) {
  const out = { running: /is running/.test(text) };
  const v = /^version:\s*(\S+)/m.exec(text);
  if (v) out.version = v[1];
  const u = /^uptime:\s*(\d+)/m.exec(text);
  if (u) out.uptime = Number(u[1]);
  const t = /^threads:\s*(\d+)/m.exec(text);
  if (t) out.threads = Number(t[1]);
  return out;
}

module.exports = { control, parseStats, parseStatus, ControlError };
