'use strict';
// A small time server (SNTP) for devices that should not ask the internet for the time. It hands out the Umbrel's
// clock, which umbrelOS keeps in sync.
const dgram = require('node:dgram');

const EPOCH = 2208988800; // 1900 to 1970
function stamp(buf, at, ms = performance.timeOrigin + performance.now()) {
  buf.writeUInt32BE(Math.floor(ms / 1000) + EPOCH, at);
  buf.writeUInt32BE(Math.floor(((ms % 1000) / 1000) * 2 ** 32) >>> 0, at + 4);
}
function reply(q, received) {
  if (q.length < 48 || (q[0] & 7) !== 3) return null; // only clients
  const r = Buffer.alloc(48);
  r[0] = (q[0] & 0x38) | 4; // same version, "server"
  r[1] = 3; // synchronised from another server
  r[2] = q[2];
  r[3] = 0xec; // about a microsecond
  r.writeUInt32BE(0x00000800, 4);
  r.writeUInt32BE(0x00001000, 8);
  r.write('\x7f\x7f\x01\x01', 12, 'latin1');
  stamp(r, 16, received - 30000);
  q.copy(r, 24, 40, 48);
  stamp(r, 32, received);
  stamp(r, 40);
  return r;
}
function listen(ip, port, onError) {
  const s = dgram.createSocket(ip.includes(':') ? 'udp6' : 'udp4');
  s.on('message', (m, from) => { const r = reply(m, performance.timeOrigin + performance.now()); if (r) s.send(r, from.port, from.address, () => {}); });
  s.on('error', onError);
  s.bind(port, ip);
  return s;
}
module.exports = { reply, listen, EPOCH };
