'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Line } = require('../lib/line');

/** A line with a clock that is moved by hand and clips that only count. */
function rig(settings) {
  const t = { now: 0, announced: [], controls: [] };
  const newClip = (o) => ({
    leadMs: o.leadMs, audioMs: 0, closed: false, done: false, firstFetchAt: null,
    push() { this.audioMs += 20; }, close() { this.closed = true; this.done = true; }, cut() { this.closed = true; this.done = true; this.wasCut = true; },
    get playMs() { return this.leadMs + this.audioMs; },
  });
  const line = new Line({ now: () => t.now, newClip, announce: (run) => { t.announced.push(run); }, control: (op) => t.controls.push(op) }, { leadMs: 300, tailMs: 600, lagMs: 400, minMs: 1000, ...settings });
  line.arm(true);
  /** `ms` of a call's audio, 20 ms at a time. */
  t.talk = (ch, sid, ms) => { for (let i = 0; i < ms / 20; i += 1) { line.frame(ch, sid, Buffer.alloc(3)); t.now += 20; if (i % 5 === 0) line.tick(); } };
  t.wait = (ms) => { for (let i = 0; i < ms / 50; i += 1) { t.now += 50; line.tick(); } };
  return { line, t };
}

test('a call is announced once it holds the minimum, while it is still going on', () => {
  const { line, t } = rig();
  line.state({ playing: { channelId: 'a', sessionId: '1' }, live: [] });
  t.talk('a', '1', 900);
  assert.strictEqual(t.announced.length, 0);
  t.talk('a', '1', 200);
  assert.strictEqual(t.announced.length, 1);
  assert.strictEqual(line.sounding.closed, false);
});

test('a key-up with nothing said is never announced', () => {
  const { line, t } = rig();
  line.state({ playing: { channelId: 'a', sessionId: '1' }, live: [] });
  t.talk('a', '1', 400);
  line.state({ playing: null, live: [] });
  t.wait(400);
  assert.strictEqual(t.announced.length, 0);
  assert.strictEqual(line.stats.blips, 1);
  assert.deepStrictEqual(t.controls, []);
});

test('the switch is held while the speakers are still sounding, and released after', () => {
  const { line, t } = rig();
  line.state({ playing: { channelId: 'a', sessionId: '1' }, live: [] });
  t.talk('a', '1', 3000);
  const run = t.announced[0];
  run.clip.firstFetchAt = 1200;                 // the speaker asked for it 1.2 s in
  line.state({ playing: null, live: [] });
  t.wait(300);
  assert.deepStrictEqual(t.controls, ['pause']);
  // It sounds until fetch + start-up + silence + the call + a tail = 1200 + 400 + 300 + 3000 + 600.
  t.wait(5500 - t.now - 100);
  assert.deepStrictEqual(t.controls, ['pause']);
  t.wait(200);
  assert.deepStrictEqual(t.controls, ['pause', 'resume']);
  assert.strictEqual(line.sounding, null);
});

test('what arrives while the switch is held is left for the switch to send again', () => {
  const { line, t } = rig();
  line.state({ playing: { channelId: 'a', sessionId: '1' }, live: [] });
  t.talk('a', '1', 2000);
  t.announced[0].clip.firstFetchAt = t.now;
  line.state({ playing: null, live: [] });
  t.wait(300);
  assert.strictEqual(line.sentPaused, true);
  line.frame('b', '2', Buffer.alloc(3));
  assert.strictEqual(line.queue.length, 0);
});

test('two calls at once are played one after the other, in the order they began', () => {
  const { line, t } = rig();
  line.state({ playing: null, live: [{ channelId: 'a', sessionId: '1' }, { channelId: 'b', sessionId: '2' }] });
  for (let i = 0; i < 100; i += 1) { line.frame('a', '1', Buffer.alloc(3)); line.frame('b', '2', Buffer.alloc(3)); t.now += 20; line.tick(); }
  assert.strictEqual(t.announced.length, 1);
  assert.strictEqual(t.announced[0].channelId, 'a');
  t.announced[0].clip.firstFetchAt = 1100;
  line.state({ playing: null, live: [] });
  t.wait(4000);
  assert.strictEqual(t.announced.length, 2);
  assert.strictEqual(t.announced[1].channelId, 'b');
});

test("with 'end', a call is announced only when it is over", () => {
  const { line, t } = rig({ startAt: 'end' });
  line.state({ playing: { channelId: 'a', sessionId: '1' }, live: [] });
  t.talk('a', '1', 3000);
  assert.strictEqual(t.announced.length, 0);
  line.state({ playing: null, live: [] });
  t.wait(300);
  assert.strictEqual(t.announced.length, 1);
});

test('a clip no speaker fetched is given up after ten seconds', () => {
  const { line, t } = rig();
  line.state({ playing: { channelId: 'a', sessionId: '1' }, live: [] });
  t.talk('a', '1', 2000);
  line.state({ playing: null, live: [] });
  t.wait(11000);
  assert.strictEqual(line.sounding, null);
  assert.strictEqual(line.stats.unfetched, 1);
  assert.deepStrictEqual(t.controls, ['pause', 'resume']);
});

test('pausing by hand holds the switch whatever the speakers are doing; disarming lets go of what waits', () => {
  const { line, t } = rig();
  line.pause(true);
  assert.deepStrictEqual(t.controls, ['pause']);
  line.pause(false);
  assert.deepStrictEqual(t.controls, ['pause', 'resume']);
  line.state({ playing: { channelId: 'a', sessionId: '1' }, live: [] });
  t.talk('a', '1', 500);
  line.arm(false);
  assert.strictEqual(line.queue.length, 0);
  line.frame('a', '1', Buffer.alloc(3));
  assert.strictEqual(line.queue.length, 0);
});

test("with 'end', a transmission that goes on and on is cut into clips of the longest length", () => {
  const { line, t } = rig({ startAt: 'end', maxMs: 5000 });
  line.state({ playing: null, live: [{ channelId: 'wx', sessionId: '1' }] });
  t.talk('wx', '1', 5200);
  assert.strictEqual(t.announced.length, 1);
  assert.ok(t.announced[0].clip.audioMs >= 5000 && t.announced[0].clip.audioMs < 5300);
  assert.strictEqual(line.open.size, 1);          // the rest is already a clip of its own
});
