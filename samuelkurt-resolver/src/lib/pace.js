'use strict';
// How fast names may be looked up. Speeds up until clearly more lookups fail than usual or answers get slow: then a server,
// the provider or the router limits us, or the line is full. From then on it stays 10% below the highest speed that worked,
// and looks again now and then whether more is possible.
const MIN = 1; // names a second
const HOLD = 10 * 60000; // so long until it looks again, twice as long each time the limit is still the same
const LONGEST = 6 * 3600e3;
// A name takes a dozen small connections, and a router remembers each for a minute or so. When its table is full, nothing
// works any more for a while. So from CAREFUL on it goes up in small steps, and stays on each of them for STEP ms.
const CAREFUL = 20;
const STEP = 20000;

class Pace {
  constructor(saved, start = 10) {
    // limit: highest speed that worked; usual: part of the names that fail at any speed; base: usual time of an answer
    Object.assign(this, { speed: start, limit: null, before: null, until: 0, hold: HOLD, usual: 0.03, base: null }, saved);
    this.good = 0; this.first = null; this.step = 0;
  }
  state() { const { speed, limit, before, until, hold, usual, base } = this; return { speed, limit, before, until, hold, usual, base }; }
  now(max) { return Math.min(max, this.speed); }

  // What came of n names: bad of them failed or took very long, ms is the median time of the others (or null). used: how
  // fast they were sent; max: more is not wanted; stuck: no answers at all any more. -> true: that was too fast
  judge({ n, bad, ms = null, now, max, used, stuck = false }) {
    if (n < 12 && !stuck) return false; // says little
    const share = bad / n;
    const slow = ms !== null && this.base !== null && ms > this.base * 3 + 200;
    const chance = Math.sqrt(n * this.usual); // small numbers vary
    let over = stuck || slow || bad > n * this.usual + 4 * chance + n * 0.05;
    if (over && !stuck && this.first && (used <= this.first.speed / 4 || used <= MIN) && !this.helped(share, ms, slow)) {
      // much slower, and it is the same: not our speed, but names or servers that are like that
      this.usual = Math.min(0.5, Math.max(this.usual, share)); if (slow) this.base = ms;
      this.limit = null; this.until = 0; this.hold = HOLD; over = false;
    }
    if (over) {
      if (!this.first) this.first = { speed: used, share, ms };
      const found = Math.max(MIN, this.good && this.good < used ? this.good : used * 0.8);
      this.hold = this.before && Math.abs(found / this.before - 1) < 0.25 ? Math.min(LONGEST, this.hold * 2) : HOLD;
      this.limit = found; this.before = found; this.until = now + this.hold; this.good = 0;
      this.speed = Math.max(MIN, used / 2);
      return true;
    }
    this.first = null;
    // "worked" means as well as ever, not just well enough
    if (bad <= n * this.usual + 1.5 * chance + n * 0.01 && (ms === null || this.base === null || ms <= this.base * 1.5 + 50)) {
      this.good = Math.max(this.good, used);
      if (ms !== null) this.base = this.base === null ? ms : this.base + (ms - this.base) * 0.1;
    }
    if (share < this.usual || this.usual < 0.15) this.usual += (Math.min(share, Math.max(0.15, this.usual)) - this.usual) * 0.05;
    if (this.limit !== null && now >= this.until) this.limit = null;
    const top = this.limit === null ? max : Math.min(max, Math.max(MIN, this.limit * 0.9));
    if (this.speed < top) {
      const known = this.limit !== null; // on the way back to what worked
      if (!known && this.speed >= CAREFUL && now - this.step < STEP) return false;
      this.speed = Math.min(top, this.speed * (known || this.speed * 1.25 <= CAREFUL ? 1.25 : 1.1)); this.step = now;
    }
    else if (this.limit !== null) this.speed = Math.min(this.speed, Math.max(MIN, this.limit * 0.9));
    return false;
  }
  // A limit lets the same number through at any speed, so at a quarter of it four times the share arrives
  helped(share, ms, slow) { return slow ? this.first.ms !== null && ms < this.first.ms * 0.8 : 1 - share > (1 - this.first.share) * 1.5; }
}

module.exports = { Pace, MIN, HOLD };
