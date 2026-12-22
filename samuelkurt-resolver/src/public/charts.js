'use strict';
/* Charts: plain SVG, drawn at the real width, redrawn when the window changes size. */

const niceMax = (m) => { if (m <= 4) return 4; const p = 10 ** Math.floor(Math.log10(m)); for (const k of [1, 2, 2.5, 4, 5, 8, 10]) if (k * p >= m) return k * p; return m; };

// Queries over time: answered below, blocked on top. d: { from, to, bucket, time: [{ t, total, blocked, cached }] }
function queryChart(el, d) {
  const W = Math.max(300, Math.round(el.clientWidth || 900)); const H = 200; const left = 46; const bottom = 22; const top = 8;
  const span = d.to - d.from;
  const maxBars = Math.floor((W - left) / 6);
  let step = d.bucket;
  while (span / step > maxBars) step *= step < 36e5 ? 1.5 : 2;
  step = Math.round(step / d.bucket) * d.bucket;
  const off = d.bucket >= 864e5 ? 0 : new Date(d.from).getTimezoneOffset() * -60000;
  const bin = (t) => Math.floor((t + off) / step) * step - off;
  const bins = new Map();
  for (let t = bin(d.from); t <= d.to; t += step) bins.set(t, { t, total: 0, blocked: 0, cached: 0 });
  for (const x of d.time) { const b = bins.get(bin(x.t)); if (b) { b.total += x.total; b.blocked += x.blocked; b.cached += x.cached; } }
  const list = [...bins.values()];
  const max = niceMax(Math.max(...list.map((b) => b.total)));
  const pw = W - left; const ph = H - top - bottom; const slot = pw / list.length; const bw = Math.max(2, slot - 2);
  const y = (v) => top + ph - (v / max) * ph;
  const long = span > 2 * 864e5;
  // labels on full hours (or midnight), as many as fit
  const room = Math.max(2, Math.floor(pw / 70));
  const unit = [1, 2, 3, 4, 6, 12, 24, 48, 72, 96, 168, 336].find((h) => span / (h * 36e5) <= room) || 720;
  const local = (t) => t - new Date(t).getTimezoneOffset() * 60000;
  const marked = (i) => { const b = list[i]; const k = Math.floor(local(b.t) / (unit * 36e5)); return i > 0 && k !== Math.floor(local(list[i - 1].t) / (unit * 36e5)); };
  const tick = (t) => (long ? day(t) : time(new Date(Math.floor(local(t) / 36e5) * 36e5 + new Date(t).getTimezoneOffset() * 60000)));
  // a bar with a rounded top on a straight base
  const bar = (x, y0, y1, cls, round) => { const h = y0 - y1; if (h <= 0) return ''; const r = round ? Math.min(3, bw / 2, h) : 0; return `<path class="${cls}" d="M${x},${y0}V${y1 + r}Q${x},${y1} ${x + r},${y1}H${x + bw - r}Q${x + bw},${y1} ${x + bw},${y1 + r}V${y0}Z"/>`; };
  const marks = list.map((b, i) => {
    const x = left + i * slot + 1; const ok = b.total - b.blocked; const base = top + ph;
    const yo = ok ? Math.min(base - 1, y(ok)) : base;
    const gap = ok && b.blocked ? 2 : 0;
    const yb = b.blocked ? Math.min(yo - gap - 1, y(b.total) - gap) : yo;
    return `<g data-i="${i}">${bar(x, base, yo, 'ok', !b.blocked)}${b.blocked ? bar(x, yo - gap, yb, 'blk', true) : ''}</g>`;
  }).join('');
  el.innerHTML = `
    <div class="legend"><span><i class="ok"></i>Answered</span><span><i class="blk"></i>Blocked</span></div>
    <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Queries over time, answered and blocked">
      <g class="grid">${[0, max / 2, max].map((v) => `<line x1="${left}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/>`).join('')}</g>
      <g class="axis">${[0, max / 2, max].map((v) => `<text x="${left - 8}" y="${y(v) + 4}" text-anchor="end">${fmt(v)}</text>`).join('')}
        ${list.map((b, i) => (marked(i) && left + i * slot < W - 30 ? `<text x="${left + i * slot}" y="${H - 5}">${tick(b.t)}</text>` : '')).join('')}</g>
      ${marks}
      ${list.map((b, i) => `<rect class="hit" data-i="${i}" x="${left + i * slot}" y="${top}" width="${slot}" height="${ph}"/>`).join('')}
    </svg><div class="tip" hidden></div>
    <details class="tbl"><summary>Show as table</summary><div class="scroll"><table class="t"><thead><tr><th>From</th><th class="num">Queries</th><th class="num">Blocked</th><th class="num">From the cache</th></tr></thead><tbody>
      ${[...list].reverse().filter((b) => b.total).map((b) => `<tr><td>${long ? day(b.t) : ''} ${time(b.t)}</td><td class="num">${fmt(b.total)}</td><td class="num">${fmt(b.blocked)}</td><td class="num">${fmt(b.cached)}</td></tr>`).join('') || '<tr><td colspan="4">No queries yet.</td></tr>'}</tbody></table></div></details>`;
  const tip = $('.tip', el); const svg = $('svg', el);
  $$('.hit', el).forEach((r) => r.addEventListener('mouseenter', () => {
    const b = list[r.dataset.i];
    $$('g[data-i]', svg).forEach((g) => g.classList.toggle('dim', g.dataset.i !== r.dataset.i));
    tip.innerHTML = `${long ? `${day(b.t)} ` : ''}${time(b.t)}–${time(b.t + step)}<br><b>${fmt(b.total)}</b> queries<br><b>${fmt(b.blocked)}</b> blocked (${b.total ? pct(b.blocked / b.total) : '–'})<br><b>${fmt(b.cached)}</b> from the cache`;
    tip.hidden = false;
    const x = left + (Number(r.dataset.i) + 0.5) * slot;
    tip.style.left = `${Math.min(Math.max(x, 80), W - 80)}px`;
    tip.style.top = `${svg.offsetTop + Math.max(y(b.total), 84)}px`;
  }));
  svg.addEventListener('mouseleave', () => { tip.hidden = true; $$('g[data-i]', svg).forEach((g) => g.classList.remove('dim')); });
  watchWidth(el, () => queryChart(el, d));
}

function watchWidth(el, draw) {
  if (el.watcher) el.watcher.disconnect();
  const w = el.clientWidth;
  el.watcher = new ResizeObserver(() => { if (el.isConnected && Math.abs(el.clientWidth - w) > 8) draw(); });
  el.watcher.observe(el);
}

// One device's activity as small bars, all devices on the same scale
function spark(points, max) {
  const n = points.length; const W = 120; const H = 24; const s = W / n;
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">${points.map((v, i) => (v ? `<rect x="${(i * s + 0.5).toFixed(1)}" y="${(H - Math.max(1.5, (v / max) * H)).toFixed(1)}" width="${Math.max(1, s - 1).toFixed(1)}" height="${Math.max(1.5, (v / max) * H).toFixed(1)}"/>` : '')).join('')}</svg>`;
}

// A ranked list with a bar behind each number. rows: [{ html, n, title }]
function ranking(rows, empty = 'Nothing yet.') {
  if (!rows.length) return `<p class="empty">${empty}</p>`;
  const max = Math.max(...rows.map((r) => r.n)); const total = rows.reduce((a, r) => a + r.n, 0);
  return `<ol class="rank">${rows.map((r) => `<li><div class="rl"><span class="rn">${r.html}</span><b title="${pct(r.n / total)} of these">${fmt(r.n)}</b></div><progress max="${max}" value="${r.n}" class="${r.cls || ''}" aria-hidden="true"></progress></li>`).join('')}</ol>`;
}
