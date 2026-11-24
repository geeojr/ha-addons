'use strict';
/*
 * The line: what the switch sends, one clip at a time, onto the speakers.
 *
 * The switch decides what this player hears and in what order (Scan, Hybrid, Live), and
 * sends each call's audio at the call's own pace. A speaker announcement cannot be mixed
 * or stopped half way, so here every stretch of audio becomes one clip and the clips are
 * announced strictly one after another:
 *
 *   - a clip is announced once it holds `minMs` of audio (so a key-up with nothing said is
 *     never announced), or, with `startAt: 'end'`, once its call has ended;
 *   - while the speakers are still sounding a clip and nothing is arriving, the switch is
 *     asked to hold (the same pause the apps use: nothing is lost, calls wait there) and
 *     released when the speakers are free - so the player never falls behind the switch.
 *
 * Everything here is driven by `tick()`; time and the outside world come in through `io`.
 */

const STALE_MS = 1500;        // no audio for this long: the stretch is over
const GONE_MS = 120;          // the switch says the call is no longer playing, and nothing came for this long
const NO_FETCH_MS = 10000;    // no speaker asked for the clip: give it up

class Line {
  /**
   * io: { now(), newClip({leadMs,gainDb}), announce(run) -> Promise, control(op), changed() }
   * settings: { startAt: 'start'|'end', minMs, leadMs, tailMs, lagMs, gainDb }
   */
  constructor(io, settings) {
    this.io = io;
    this.s = { startAt: 'start', minMs: 1000, maxMs: 30000, leadMs: 300, tailMs: 600, lagMs: 400, gainDb: 0, ...settings };
    this.open = new Map();      // key -> run still receiving audio
    this.queue = [];            // runs in the order they began, not yet announced
    this.sounding = null;       // the run on the speakers
    this.armed = false;
    this.userPaused = false;
    this.held = false;          // we asked the switch to hold
    this.sentPaused = false;    // what the switch was last told
    this.active = new Set();    // calls the switch says it is playing to us now
    this.info = new Map();      // key -> what the switch said about the call
    this.last = null;           // the clip announced before this one
    this.stats = { announced: 0, blips: 0, dropped: 0, unfetched: 0 };
  }

  set(settings) { Object.assign(this.s, settings); }

  static key(channelId, sessionId) { return `${channelId}|${sessionId}`; }

  /** One Opus packet from the switch. */
  frame(channelId, sessionId, opus) {
    // While the switch is held nothing should arrive; what does was already on its way and
    // will be sent again from a little earlier when the hold ends.
    if (!this.armed || this.sentPaused) return;
    const key = Line.key(channelId, sessionId);
    let run = this.open.get(key);
    if (!run) {
      run = { key, channelId, sessionId, clip: this.io.newClip({ leadMs: this.s.leadMs, gainDb: this.s.gainDb }), beganAt: this.io.now(), lastAt: 0, closed: false, announcedAt: null };
      this.open.set(key, run);
      this.queue.push(run);
    }
    run.clip.push(opus);
    run.lastAt = this.io.now();
  }

  /** The switch's own account of what it is playing to us. */
  state(st) {
    this.active = new Set();
    const note = (c) => { if (c && c.channelId) { const k = Line.key(c.channelId, c.sessionId); this.active.add(k); this.info.set(k, c); } };
    note(st && st.playing);
    for (const c of (st && st.live) || []) note(c);
    if (this.info.size > 200) for (const k of this.info.keys()) { if (this.info.size <= 100) break; if (!this.active.has(k)) this.info.delete(k); }
    this.tick();
  }

  arm(on) {
    if (this.armed === on) return;
    this.armed = on;
    if (!on) this.dropAll(true);
    this.held = false; this.sentPaused = false;
    this.tick();
  }

  /** The connection dropped: a new one starts with no hold. */
  reset() { this.dropAll(false); this.held = false; this.sentPaused = false; this.active.clear(); }

  pause(on) { this.userPaused = on; this.tick(); }

  /** Let go of what has not been announced yet. A clip the speakers already have plays out. */
  dropAll(cutSounding) {
    for (const r of this.queue) { r.clip.cut(); this.stats.dropped += 1; }
    this.queue = []; this.open.clear();
    if (cutSounding && this.sounding) { if (!this.sounding.clip.done) this.sounding.clip.cut(); this.sounding = null; }
  }

  closeRun(run) {
    if (run.closed) return;
    run.closed = true; run.clip.close();
    this.open.delete(run.key);
  }

  tick() {
    const now = this.io.now();
    // 1. Stretches that are over.
    for (const run of Array.from(this.open.values())) {
      const quiet = now - run.lastAt;
      // Announced only when over, a transmission that goes on and on (a weather broadcast)
      // would never be heard: it is cut into clips of `maxMs`, one after the other.
      const tooLong = this.s.startAt === 'end' && run.clip.audioMs >= this.s.maxMs;
      if (quiet >= STALE_MS || (quiet >= GONE_MS && !this.active.has(run.key)) || run.clip.closed || tooLong) this.closeRun(run);
    }
    // 2. Has the clip on the speakers finished?
    const s = this.sounding;
    if (s) {
      const fetched = s.clip.firstFetchAt;
      if (fetched == null && now - s.announcedAt > NO_FETCH_MS) {
        this.stats.unfetched += 1; s.problem = 'no speaker fetched it'; if (!s.clip.done) s.clip.cut(); this.closeRun(s);
        this.last = s; this.sounding = null;
      } else if (s.closed && fetched != null && now >= fetched + this.s.lagMs + s.clip.playMs + this.s.tailMs) {
        this.last = s; this.sounding = null;
      } else if (s.failed) { this.last = s; this.sounding = null; }
    }
    // 3. The next one.
    while (!this.sounding && this.queue.length > 0) {
      const run = this.queue[0];
      if (run.closed && run.clip.audioMs < this.s.minMs) { this.queue.shift(); run.clip.cut(); this.stats.blips += 1; continue; }
      const ready = run.closed || (this.s.startAt !== 'end' && run.clip.audioMs >= this.s.minMs);
      if (!ready) break;
      this.queue.shift();
      run.announcedAt = now;
      this.sounding = run;
      this.stats.announced += 1;
      Promise.resolve(this.io.announce(run)).catch((err) => { run.failed = String((err && err.message) || err); });
    }
    // 4. Hold the switch while the speakers are busy and nothing is arriving.
    // Not while the switch is still sending (a long transmission cut into clips carries on
    // between them) - unless clips are piling up faster than the speakers play them.
    const busy = this.sounding != null || this.queue.length > 0;
    const piling = this.queue.filter((r) => r.closed).length >= 2;
    this.held = this.armed && busy && ((this.open.size === 0 && this.active.size === 0) || piling);
    const want = this.armed && (this.userPaused || this.held);
    if (this.armed && want !== this.sentPaused) { this.sentPaused = want; this.io.control(want ? 'pause' : 'resume'); }
    if (this.io.changed) this.io.changed();
  }
}

module.exports = { Line };
