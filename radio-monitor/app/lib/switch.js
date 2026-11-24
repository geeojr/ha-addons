'use strict';
/*
 * The Radio Monitor switch, as one of its apps sees it: paired by code like a phone, then
 * REST with the session it was given and the same Socket.IO connection the apps use
 * ('listen', 'listener-control', audio 'frame's, 'listener' state, 'ce' events).
 */
const { io } = require('socket.io-client');

const COOKIE = 'rm_session';
const UA = 'RadioMonitor-HomeAssistant';

function cleanUrl(u) {
  let s = String(u || '').trim().replace(/\/+$/, '');
  if (s && !/^https?:\/\//i.test(s)) s = 'http://' + s;
  return s;
}

async function call(url, method, path, session, body) {
  const headers = { 'User-Agent': UA, Accept: 'application/json' };
  if (session) headers.Cookie = `${COOKIE}=${session}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let r;
  try {
    r = await fetch(url + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000), redirect: 'manual' });
  } catch (e) {
    throw Object.assign(new Error(`The switch at ${url} could not be reached (${(e.cause && e.cause.code) || e.message}).`), { code: 0 });
  }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!r.ok) throw Object.assign(new Error((json && json.error) || `The switch answered ${r.status}.`), { code: r.status });
  if (json == null) throw Object.assign(new Error('That address is not a Radio Monitor switch.'), { code: r.status });
  return json;
}

/** Ask to be adopted: the switch gives a code to show and a token to ask with. */
const startPairing = (url, name) => call(cleanUrl(url), 'POST', '/auth/app/pair', null, { name, platform: 'homeassistant' });
const pollPairing = (url, token) => call(cleanUrl(url), 'GET', `/auth/app/pair/${encodeURIComponent(token)}`, null);

class Switch {
  /** on: { up(), down(), unauthenticated(), event(type, subject, data), frame(channelId, sessionId, opus), state(listenerState) } */
  constructor(url, session, on) {
    this.url = cleanUrl(url); this.session = session; this.on = on; this.socket = null; this.connected = false;
  }

  get(path) { return call(this.url, 'GET', path, this.session); }
  patch(path, body) { return call(this.url, 'PATCH', path, this.session, body); }
  put(path, body) { return call(this.url, 'PUT', path, this.session, body); }
  post(path, body) { return call(this.url, 'POST', path, this.session, body); }

  connect() {
    if (this.socket) return;
    const s = io(this.url, {
      transports: ['websocket'], forceNew: true, reconnection: true, reconnectionDelay: 1000, reconnectionDelayMax: 15000,
      extraHeaders: { Cookie: `${COOKIE}=${this.session}`, 'User-Agent': UA },
    });
    this.socket = s;
    s.on('connect', () => { this.connected = true; this.on.up(); });
    s.on('disconnect', () => { this.connected = false; this.on.down(); });
    s.on('connect_error', (err) => {
      this.connected = false;
      const msg = String((err && err.message) || err);
      if (/unauthenticated|no-access/.test(msg)) this.on.unauthenticated(); else this.on.down(msg);
    });
    s.on('ce', (evt) => { if (evt && evt.type) this.on.event(evt.type, evt.subject || null, evt.data || {}); });
    // One message per Opus packet: (channelId, sessionId, seq, bytes).
    s.on('frame', (channelId, sessionId, _seq, bytes) => {
      if (bytes == null) return;
      this.on.frame(String(channelId), String(sessionId), Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
    });
    s.on('listener', (state) => this.on.state(state || {}));
  }

  /** Which channels this player is listening to. Answers with the ones the switch allowed. */
  listen(channelIds) {
    return new Promise((resolve) => {
      if (!this.socket || !this.connected) { resolve(null); return; }
      const t = setTimeout(() => resolve(null), 5000);
      this.socket.emit('listen', { channels: channelIds }, (r) => { clearTimeout(t); resolve(r || null); });
    });
  }

  /** stop / skip / clear / pause / resume. */
  control(op) { if (this.socket && this.connected) this.socket.emit('listener-control', { op }); }

  close() {
    if (!this.socket) return;
    this.socket.removeAllListeners(); this.socket.disconnect(); this.socket = null; this.connected = false;
  }
}

module.exports = { Switch, startPairing, pollPairing, cleanUrl };
