'use strict';
/*
 * A clip is one stretch of a call as an MP3 a speaker can fetch: Opus packets go in as they
 * arrive, ffmpeg turns them into MP3, and whoever asks for the clip is sent what there is so
 * far and then the rest as it is made. A speaker can therefore start a call while it is
 * still going on.
 */
const { spawn } = require('child_process');
const { randomBytes } = require('crypto');
const { OggOpus, packetSamples } = require('./ogg');

const KEEP_MS = 3 * 60 * 1000;          // a finished clip stays fetchable this long
const MAX_CLIP_MS = 10 * 60 * 1000;     // nothing on a radio is one transmission for longer

class Clip {
  constructor(opts) {
    this.id = randomBytes(12).toString('hex');
    this.leadMs = opts.leadMs || 0;
    this.audioMs = 0;                    // length of the call audio put in
    this.chunks = [];
    this.bytes = 0;
    this.closed = false;                 // no more packets will come
    this.done = false;                   // ffmpeg has finished: the MP3 is complete
    this.failed = null;
    this.firstFetchAt = null;
    this.fetches = 0;
    this.readers = new Set();
    this.createdAt = Date.now();
    this.ogg = new OggOpus();
    const filters = [];
    if (this.leadMs > 0) filters.push(`adelay=${Math.round(this.leadMs)}`);
    if (opts.gainDb) filters.push(`volume=${Number(opts.gainDb)}dB`);
    // `input`: ffmpeg makes the audio itself (the test sound) instead of being fed a call.
    const input = opts.input || ['-fflags', '+nobuffer', '-probesize', '2048', '-analyzeduration', '0', '-f', 'ogg', '-i', 'pipe:0'];
    if (opts.input) { this.closed = true; this.audioMs = opts.durationMs || 0; }
    const args = ['-hide_banner', '-loglevel', 'error', ...input, ...(filters.length ? ['-af', filters.join(',')] : []),
      '-ac', '1', '-ar', '44100', '-c:a', 'libmp3lame', '-b:a', '96k', '-write_xing', '0', '-id3v2_version', '0',
      '-flush_packets', '1', '-f', 'mp3', 'pipe:1'];
    this.proc = spawn(opts.ffmpeg || 'ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdin.on('error', () => { /* ffmpeg went away; 'close' reports it */ });
    this.proc.stdout.on('data', (b) => {
      this.chunks.push(b); this.bytes += b.length;
      for (const r of this.readers) r.write(b);
    });
    let err = '';
    this.proc.stderr.on('data', (b) => { if (err.length < 2000) err += b; });
    this.proc.on('error', (e) => { this.failed = e.message; this.finish(); });
    this.proc.on('close', (code) => { if (code && !this.failed) this.failed = (err.trim().split('\n').pop() || `ffmpeg exited ${code}`); this.finish(); });
    if (opts.input) this.proc.stdin.end(); else this.proc.stdin.write(this.ogg.headers());
  }

  /** One Opus packet of the call. */
  push(packet) {
    if (this.closed) return;
    this.audioMs += (packetSamples(packet) || 960) / 48;
    this.proc.stdin.write(this.ogg.packet(packet));
    if (this.audioMs >= MAX_CLIP_MS) this.close();
  }

  /** The call (or this stretch of it) is over. */
  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.proc.stdin.end(); } catch { /* already gone */ }
  }

  finish() {
    if (this.done) return;
    this.done = true; this.closed = true; this.doneAt = Date.now();
    for (const r of this.readers) r.end();
    this.readers.clear();
  }

  /** Stop it where it is: readers get no more. */
  cut() {
    this.closed = true;
    try { this.proc.kill('SIGKILL'); } catch { /* already gone */ }
    this.finish();
  }

  /** How long the clip plays for: the silence put in front, then the call. */
  get playMs() { return this.leadMs + this.audioMs; }

  /** Send the clip to a speaker: what there is, then the rest as it comes. */
  serve(req, res) {
    this.fetches += 1;
    if (this.firstFetchAt == null) this.firstFetchAt = Date.now();
    const head = { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none' };
    if (this.done) head['Content-Length'] = this.bytes;
    res.writeHead(200, head);
    if (req.method === 'HEAD') { res.end(); return; }
    for (const c of this.chunks) res.write(c);
    if (this.done) { res.end(); return; }
    this.readers.add(res);
    res.on('close', () => this.readers.delete(res));
  }
}

class Clips {
  constructor(opts = {}) { this.opts = opts; this.clips = new Map(); }

  create(opts) {
    const c = new Clip({ ...this.opts, ...opts });
    this.clips.set(c.id, c);
    this.sweep();
    return c;
  }

  get(id) { return this.clips.get(id); }

  sweep() {
    const now = Date.now();
    for (const [id, c] of this.clips) if (c.done && now - (c.doneAt || c.createdAt) > KEEP_MS) this.clips.delete(id);
  }
}

module.exports = { Clips, Clip };
