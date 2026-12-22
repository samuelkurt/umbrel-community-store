'use strict';
// Things you should know about (the Diagnosis page): the same message only counts up.
const fs = require('node:fs');
const { writeFile } = require('./lists');

class Notices {
  constructor(file) { this.file = file; this.list = []; this.dirty = false; try { this.list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ } }
  add(code, text, key = '') {
    const now = Date.now();
    const id = `${code}:${key}`;
    const old = this.list.find((n) => n.id === id);
    if (old) { old.count++; old.last = now; old.text = text; } else this.list.push({ id, code, text, first: now, last: now, count: 1 });
    if (this.list.length > 100) this.list.sort((a, b) => a.last - b.last).shift();
    this.dirty = true;
  }
  remove(id) { this.list = id ? this.list.filter((n) => n.id !== id) : []; this.dirty = true; this.save(); }
  removeCode(code) { const n = this.list.length; this.list = this.list.filter((x) => x.code !== code); if (n !== this.list.length) this.dirty = true; }
  save() { if (!this.dirty) return; this.dirty = false; try { writeFile(this.file, JSON.stringify(this.list)); } catch (e) { console.error(`notices: ${e.message}`); } }
  all() { return [...this.list].sort((a, b) => b.last - a.last); }
}
module.exports = { Notices };
