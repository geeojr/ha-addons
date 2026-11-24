'use strict';
/*
 * One endless MP3 stream of what the switch sends: calls as they arrive, silence between
 * them. A speaker plays it like an internet radio station and can join at any moment.
 *
 * Opus packets go into a short line and are taken out at their own pace, one every 20 ms;
 * when the line is empty a packet of silence goes in its place, so the stream never stops.
 * One ffmpeg turns that into MP3 for however many speakers are connected.
 */
const { spawn } = require('child_process');
const { OggOpus } = require('./ogg');

const SILENCE = Buffer.from([0xf8, 0xff, 0xfe]);    // 20 ms of nothing, as an Opus packet
const FRAME_MS = 20;
const MAX_LINE = 30 * 1000 / FRAME_MS;              // at most 30 s behind (two calls at once play one after the other)

class Stream {
  constructor(opts = {}) {
    this.opts = opts; this.proc = null; this.timer = null; this.line = []; this.readers = new Set();
    this.sent = 0; this.startedAt = 0; this.lastAudioAt = 0; this.dropped = 0; this.failed = null;
    this.recent = [];                                // the last second or so, to start a new listener quickly
  }

  get running() { return this.proc != null; }
  /** Sound is going out now (not the silence between calls). */
  get sounding() { return this.running && Date.now() - this.lastAudioAt < 300; }

  start(gainDb) {
    if (this.proc) return;
    this.failed = null; this.line = []; this.sent = 0; this.recent = [];
    const args = ['-hide_banner', '-loglevel', 'error', '-fflags', '+nobuffer', '-probesize', '2048', '-analyzeduration', '0', '-f', 'ogg', '-i', 'pipe:0',
      ...(gainDb ? ['-af', `volume=${Number(gainDb)}dB`] : []),
      '-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '96k', '-write_xing', '0', '-id3v2_version', '0', '-flush_packets', '1', '-f', 'mp3', 'pipe:1'];
    const proc = spawn(this.opts.ffmpeg || 'ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.ogg = new OggOpus();
    proc.stdin.on('error', () => {});
    proc.stdout.on('data', (b) => {
      this.recent.push(b); if (this.recent.length > 40) this.recent.shift();
      for (const r of this.readers) r.write(b);
    });
    let err = '';
    proc.stderr.on('data', (b) => { if (err.length < 2000) err += b; });
    proc.on('close', (code) => {
      if (this.proc !== proc) return;
      this.failed = err.trim().split('\n').pop() || `ffmpeg exited ${code}`;
      this.stop();
      if (this.opts.onFail) this.opts.onFail(this.failed);
    });
    proc.stdin.write(this.ogg.headers());
    this.startedAt = Date.now();
    this.timer = setInterval(() => this.pump(), FRAME_MS);
  }

  /** Send as many packets as the clock says are due. */
  pump() {
    if (!this.proc) return;
    const due = Math.floor((Date.now() - this.startedAt) / FRAME_MS) + 3;     // a little ahead, so the encoder never runs dry
    while (this.sent < due) {
      const p = this.line.shift();
      if (p) this.lastAudioAt = Date.now();
      this.proc.stdin.write(this.ogg.packet(p || SILENCE));
      this.sent += 1;
    }
  }

  /** One Opus packet of a call. */
  push(opus) {
    if (!this.proc) return;
    if (this.line.length >= MAX_LINE) { this.line.shift(); this.dropped += 1; }
    this.line.push(opus);
  }

  /** Let go of what has not gone out yet. */
  clear() { this.line = []; }

  stop() {
    clearInterval(this.timer); this.timer = null;
    const p = this.proc; this.proc = null;
    if (p) { try { p.kill('SIGKILL'); } catch { /* gone */ } }
    for (const r of this.readers) r.end();
    this.readers.clear(); this.line = [];
  }

  serve(req, res) {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none', 'icy-name': 'Radio Monitor' });
    if (req.method === 'HEAD' || !this.proc) { res.end(); return; }
    for (const b of this.recent) res.write(b);
    this.readers.add(res);
    res.on('close', () => this.readers.delete(res));
  }
}

module.exports = { Stream, SILENCE };
