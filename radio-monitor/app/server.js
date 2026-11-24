#!/usr/bin/env node
'use strict';
/*
 * Radio Monitor Player - a Home Assistant add-on that listens to a Radio Monitor switch the
 * way one of its phone apps does, and plays the calls on the house speakers as
 * announcements (over what is playing, which is turned down for them).
 *
 *  - Paired by code: the add-on shows a code, a signed-in person types it into the switch's
 *    web app, and the add-on is given a session of its own. Which channels it has comes
 *    from the app profile it is given at the switch.
 *  - The switch decides what is heard and in what order (Scan / Hybrid / Live); each call
 *    becomes an MP3 clip (lib/clips.js) announced on the chosen speakers, one clip at a
 *    time (lib/line.js).
 *  - Entities by MQTT discovery (device "Radio Monitor"): listening, pause, mode, a switch
 *    per channel and per speaker, what is playing. The panel (ingress) does the same and
 *    the pairing.
 *
 * One HTTP port. /clip/<id>.mp3 is open to the network (the speakers fetch it, and the id
 * is unguessable); everything else answers only to Home Assistant's own network (ingress
 * and other add-ons).
 */
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const { Clips } = require('./lib/clips');
const { Line } = require('./lib/line');
const { Stream } = require('./lib/stream');
const { randomBytes } = require('crypto');
const { Switch, startPairing, pollPairing, cleanUrl } = require('./lib/switch');
const HA = require('./lib/ha');

const VERSION = require('./package.json').version;
const PORT = Number(process.env.RMP_PORT) || 7130;
const DIR = process.env.RMP_DIR || (fs.existsSync('/data/options.json') ? '/data' : path.join(os.homedir(), '.config/radio-monitor-player'));
const STATE_PATH = path.join(DIR, 'state.json');
const OPTIONS = loadJson('/data/options.json', {});
const BASE = 'radio_monitor';                       // MQTT topic root and discovery node
const MODES = { scan: 'Scan', hybrid: 'Hybrid', live: 'Live' };
const ROLES = ['scan', 'priority', 'live', 'mute'];
const logLines = [];
const log = (...a) => { const line = a.join(' '); console.log(new Date().toISOString(), line); logLines.unshift({ at: Date.now(), line }); logLines.length = Math.min(logLines.length, 60); };

function loadJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return dflt; } }
function saveJson(p, v) { fs.mkdirSync(path.dirname(p), { recursive: true }); const tmp = p + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(v, null, 1), { mode: 0o600 }); fs.renameSync(tmp, p); }

// ---------- what is kept ----------
const DEFAULTS = { output: 'announce', streamFormat: 'mp3', streamKey: '', switchUrl: '', session: '', name: 'Home Assistant', armed: false, speakers: [], volume: 0, startAt: 'start', maxClipS: 30, minCallS: 1, leadMs: 300, lagMs: 400, gainDb: 0, dashboard: false, published: [] };
const state = { ...DEFAULTS, ...loadJson(STATE_PATH, {}) };
const save = () => saveJson(STATE_PATH, state);
if (!state.streamKey) { state.streamKey = randomBytes(12).toString('hex'); save(); }
const streaming = () => state.output === 'stream';

// ---------- what is known now ----------
const rt = {
  who: '', channels: [], selected: new Set(), roles: {}, mode: 'scan', disabled: false,
  connected: false, problem: '', listener: null, speakers: [], speakersAt: 0, clipHost: null,
  pairing: null, last: null, userPaused: false, mqtt: false,
};
let sw = null;
let mq = null;

const clips = new Clips();
const lineSettings = () => ({ startAt: state.startAt === 'end' ? 'end' : 'start', minMs: Math.max(0, state.minCallS * 1000), maxMs: Math.max(5, state.maxClipS) * 1000, leadMs: state.leadMs, lagMs: state.lagMs, gainDb: state.gainDb });
const line = new Line({
  now: () => Date.now(),
  newClip: (o) => clips.create(o),
  announce: (run) => announceRun(run),
  control: (op) => { if (sw) sw.control(op); },
  changed: () => publishSoon(),
}, lineSettings());
const stream = new Stream({ onFail: (why) => { log('the stream stopped:', why); rt.problem = `The stream stopped (${why}).`; if (state.armed && streaming()) setTimeout(() => { if (state.armed && streaming() && !stream.running) stream.start(state.gainDb, state.streamFormat); }, 2000); } });

// ---------- the switch ----------
const label = (channelId) => (rt.channels.find((c) => c.id === channelId) || {}).label || 'channel';

/** Talkgroup and talker of a call, from what the switch said about it. */
function describe(run) {
  const info = line.info.get(run.key) || {};
  const p = info.p25 || {};
  const str = (v) => (v == null || v === '' || v === 'null' ? null : String(v));
  const talkgroup = str(p.tgAlpha) || (p.tgId != null ? `TG ${p.tgId}` : null);
  const talker = str(p.sourceUnitAlias) || (p.sourceUnitId ? `unit ${p.sourceUnitId}` : null);
  return { channelId: run.channelId, channel: label(run.channelId), talkgroup, talker, encrypted: p.encrypted === true };
}

function connect() {
  if (sw) { sw.close(); sw = null; }
  rt.connected = false; rt.listener = null;
  if (!state.switchUrl || !state.session) return;
  sw = new Switch(state.switchUrl, state.session, {
    up: () => { rt.connected = true; rt.problem = ''; line.reset(); log('connected to the switch'); refresh(); },
    down: (why) => { if (rt.connected) log('connection to the switch dropped'); rt.connected = false; rt.listener = null; line.reset(); if (why) rt.problem = `The switch could not be reached (${why}).`; publishSoon(); },
    unauthenticated: () => { log('the switch no longer accepts this pairing'); forget('The switch no longer accepts this pairing. Pair again.'); },
    event: (type) => { if (type === 'radio-monitor.radio.config' || type === 'radio-monitor.channels.changed') refreshSoon(); },
    frame: (channelId, sessionId, opus) => { if (!streaming()) line.frame(channelId, sessionId, opus); else if (state.armed && !rt.userPaused) { rt.heard = Line.key(channelId, sessionId); stream.push(opus); } },
    state: (st) => { rt.listener = st; line.state(st); },
  });
  sw.connect();
}

function forget(why) {
  if (sw) { sw.close(); sw = null; }
  line.arm(false);
  state.session = ''; state.armed = false; save();
  rt.connected = false; rt.channels = []; rt.selected = new Set(); rt.listener = null; rt.problem = why || '';
  publishAll();
}

let refreshTimer = null;
function refreshSoon() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 400); }

/** Read what this player has been given: its channels (its app profile), its selection and mode. */
async function refresh() {
  if (!sw) return;
  try {
    const [who, chans, cons, radio] = await Promise.all([sw.get('/api/whoami'), sw.get('/api/channels'), sw.get('/api/console'), sw.get('/api/radio').catch((e) => { if (e.code === 401) throw e; return {}; })]);
    rt.who = who.displayName || '';
    rt.disabled = radio.disabled === true;
    const given = Array.isArray(radio.channels) ? new Map(radio.channels.map((c, i) => [c.channelId, { at: i, group: c.group }])) : null;
    let list = (chans.items || []).filter((c) => c.enabled !== false && !rt.disabled && (!given || given.has(c.id)))
      .map((c) => ({ id: c.id, label: c.label || 'channel', group: (given && given.get(c.id).group) || c.groupLabel || '' }));
    if (given) list = list.sort((a, b) => given.get(a.id).at - given.get(b.id).at);
    rt.channels = list; rt.channelsRead = true;
    const ids = new Set(list.map((c) => c.id));
    rt.selected = new Set((cons.listenChannels || []).filter((id) => ids.has(id)));
    rt.roles = cons.channelRoles || {};
    rt.mode = MODES[cons.runMode] ? cons.runMode : 'scan';
    rt.problem = rt.disabled ? 'This player is switched off at the switch (Apps and profiles).' : '';
    await listenNow();
    publishAll();
  } catch (e) {
    if (e.code === 401) { forget('The switch no longer accepts this pairing. Pair again.'); return; }
    rt.problem = e.message; log('refresh failed:', e.message); publishSoon();
  }
}

async function listenNow() {
  if (!sw || !rt.connected) return;
  if (!state.armed) return;
  const r = await sw.listen(Array.from(rt.selected));
  if (r && r.denied && r.denied.length) log('the switch refused', r.denied.length, 'channel(s)');
  // A new listening session starts unpaused; the line says again what it wants.
  line.sentPaused = false; line.tick();
  if (streaming() && rt.userPaused) sw.control('pause');
}

function arm(on) {
  state.armed = !!on; save();
  line.arm(state.armed && !streaming());
  if (state.armed) listenNow(); else if (sw) sw.control('stop');
  log(state.armed ? 'listening' : 'stopped listening');
  if (streaming()) {
    if (state.armed) { stream.start(state.gainDb, state.streamFormat); startStreamOnSpeakers(); }
    else { const targets = chosenSpeakers(); stream.stop(); if (targets.length) HA.stop(targets).catch((e) => log('could not stop the speakers:', e.message)); }
  } else stream.stop();
  publishSoon();
}

/** Tell the chosen speakers to play the stream. It becomes their source, in place of what they were playing. */
async function startStreamOnSpeakers() {
  try {
    await loadSpeakers(false);
    const targets = chosenSpeakers();
    if (targets.length === 0) throw new Error('no speaker is chosen');
    const url = `${await clipBase()}/stream/${state.streamKey}.${state.streamFormat === 'wav' ? 'wav' : 'mp3'}`;
    rt.clipUrl = url;
    await HA.playStream(targets, url);
    log(`stream started on ${targets.length} speaker(s)`);
  } catch (e) { log('could not start the stream on the speakers:', e.message); rt.problem = `The stream could not be started on the speakers: ${e.message}`; }
}

/** Announcements over what is playing, or an endless stream the speakers play as their source. */
function setOutput(output) {
  const next = output === 'stream' ? 'stream' : 'announce';
  if (next === state.output) return;
  const was = state.armed;
  if (was) arm(false);
  state.output = next; save();
  log(next === 'stream' ? 'now playing as a stream' : 'now playing as announcements');
  if (was) arm(true);
}

async function setChannels(next) {
  rt.selected = next;
  publishSoon();
  if (!sw) return;
  try { await sw.patch('/api/console', { listenChannels: Array.from(next) }); } catch (e) { rt.problem = e.message; log('could not save the selection:', e.message); }
  await listenNow();
}

async function setMode(mode) {
  if (!MODES[mode] || !sw) return;
  rt.mode = mode; publishSoon();
  try { await sw.patch('/api/console', { runMode: mode }); } catch (e) { rt.problem = e.message; }
}

async function setRole(channelId, role) {
  if (!ROLES.includes(role) || !sw) return;
  if (role === 'scan') delete rt.roles[channelId]; else rt.roles[channelId] = role;
  try { await sw.put(`/api/console/channels/${channelId}/role`, { role }); } catch (e) { rt.problem = e.message; }
  publishSoon();
}

function pause(on) { rt.userPaused = !!on; line.pause(rt.userPaused); if (streaming() && state.armed && sw) { sw.control(rt.userPaused ? 'pause' : 'resume'); if (rt.userPaused) stream.clear(); } publishSoon(); }
function skip() { if (sw) sw.control('skip'); stream.clear(); line.dropAll(true); line.tick(); }
function catchUp() { if (sw) sw.control('clear'); stream.clear(); line.dropAll(false); line.tick(); }

// ---------- pairing ----------
async function pair(url, name) {
  const u = cleanUrl(url);
  if (!u) throw new Error('Give the address of the switch.');
  const nm = String(name || state.name || 'Home Assistant').slice(0, 60);
  const r = await startPairing(u, nm);
  if (!r.code || !r.pollToken) throw new Error('That address is not a Radio Monitor switch.');
  rt.pairing = { url: u, name: nm, code: r.code, token: r.pollToken, expiresAt: Date.now() + (r.expiresInSeconds || 600) * 1000 };
  log('pairing started with', u);
  pollPair();
}

let pairTimer = null;
function pollPair() {
  clearTimeout(pairTimer);
  const p = rt.pairing;
  if (!p) return;
  if (Date.now() > p.expiresAt) { rt.pairing = null; rt.problem = 'The code ran out before it was typed in. Start again.'; return; }
  pairTimer = setTimeout(async () => {
    try {
      const r = await pollPairing(p.url, p.token);
      if (rt.pairing !== p) return;
      if (r.status === 'approved' && r.session) {
        rt.pairing = null;
        state.switchUrl = p.url; state.session = r.session; state.name = p.name; state.armed = false; save();
        log('paired');
        // A house speaker starts quiet: Scan, and no channel on until one is switched on.
        const fresh = new Switch(p.url, r.session, {});
        await fresh.patch('/api/console', { runMode: 'scan', listenChannels: [] }).catch((e) => log('could not set the starting mode:', e.message));
        connect();
        return;
      }
      if (r.status === 'expired') { rt.pairing = null; rt.problem = 'The code ran out before it was typed in. Start again.'; return; }
    } catch (e) { rt.problem = e.message; }
    pollPair();
  }, 2000);
}

function unpair() {
  const s = sw;
  if (s) s.post('/auth/logout', {}).catch(() => {});
  setTimeout(() => forget(''), 300);
  rt.pairing = null;
  log('unpaired');
}

// ---------- speakers ----------
async function loadSpeakers(force) {
  if (!HA.available) return rt.speakers;
  if (!force && Date.now() - rt.speakersAt < 30000) return rt.speakers;
  try { rt.speakers = await HA.speakers(); rt.speakersAt = Date.now(); } catch (e) { log('could not read the speakers:', e.message); }
  return rt.speakers;
}

async function clipBase() {
  if (OPTIONS.clip_host) return `http://${OPTIONS.clip_host}:${PORT}`;
  if (!rt.clipHost) rt.clipHost = await HA.lanAddress();
  if (!rt.clipHost) throw new Error('This machine\'s address on the network is not known. Set it in the add-on\'s configuration (clip_host).');
  return `http://${rt.clipHost}:${PORT}`;
}

/** The chosen speakers, leaving out one that is also in a chosen group. */
function chosenSpeakers() {
  const known = new Map(rt.speakers.map((s) => [s.entityId, s]));
  const chosen = state.speakers.filter((id) => known.has(id) || rt.speakers.length === 0);
  const inGroup = new Set();
  for (const id of chosen) for (const m of (known.get(id) || {}).members || []) inGroup.add(m);
  return chosen.filter((id) => !inGroup.has(id));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `whole`: the speakers are given the clip only once it is complete, as a file of known length. */
async function playClip(clip, whole) {
  const targets = chosenSpeakers();
  if (targets.length === 0) throw new Error('no speaker is chosen');
  for (let i = 0; whole && !clip.done && i < 150; i += 1) await sleep(100);
  if (clip.failed) throw new Error(`the audio could not be made (${clip.failed})`);
  const url = `${await clipBase()}/clip/${clip.id}.mp3`;
  rt.clipUrl = url;
  await HA.announce(targets, url, state.volume);
  return targets;
}

async function announceRun(run) {
  const d = describe(run);
  try {
    const targets = await playClip(run.clip, state.startAt === 'end');
    log(`playing ${d.channel}${d.talkgroup ? ' · ' + d.talkgroup : ''}${d.talker ? ' · ' + d.talker : ''} on ${targets.length} speaker(s)`);
  } catch (e) {
    log(`could not play ${d.channel}: ${e.message}`);
    rt.problem = `A call could not be played: ${e.message}`;
    throw e;
  }
}

/** A sound of beeps a second apart, made at the pace it plays at when `paced` - the way a call arrives. */
async function testSound(paced) {
  const seconds = 6;
  const src = `aevalsrc=0.25*sin(2*PI*700*t)*lt(mod(t\\,1)\\,0.15):s=48000:d=${seconds}`;
  const clip = clips.create({ leadMs: state.leadMs, gainDb: 0, durationMs: seconds * 1000, input: [...(paced ? ['-re'] : []), '-f', 'lavfi', '-i', src] });
  const targets = await playClip(clip, !paced);
  log(`test sound (${paced ? 'made as it plays' : 'whole'}) on ${targets.join(', ')}`);
  for (let i = 0; clip.firstFetchAt == null && i < 60; i += 1) await sleep(100);
  const fetched = clip.firstFetchAt != null;
  if (!fetched) log('no speaker asked for the test sound within six seconds');
  return { clip: clip.id, targets, fetched };
}

// ---------- what is playing ----------
function nowPlaying() {
  if (streaming()) {
    if (!stream.sounding || !rt.heard) return null;
    const [channelId, sessionId] = rt.heard.split('|');
    if (rt.heardSince?.key !== rt.heard) rt.heardSince = { key: rt.heard, at: Date.now() };
    return { ...describe({ key: rt.heard, channelId, sessionId }), since: rt.heardSince.at, part: 'live' };
  }
  const run = line.sounding;
  if (!run) return null;
  return { ...describe(run), since: run.announcedAt, part: run.closed ? 'whole' : 'still going' };
}

function snapshot() {
  const st = rt.listener || {};
  const now = nowPlaying();
  if (now) rt.last = { ...now, at: Date.now() };
  return {
    version: VERSION, paired: !!state.session, switchUrl: state.switchUrl, name: state.name, who: rt.who,
    connected: rt.connected, problem: rt.problem, disabled: rt.disabled,
    pairing: rt.pairing ? { code: rt.pairing.code, url: rt.pairing.url, expiresAt: rt.pairing.expiresAt } : null,
    armed: state.armed, paused: rt.userPaused, mode: rt.mode,
    channels: rt.channels.map((c) => ({ ...c, on: rt.selected.has(c.id), role: rt.roles[c.id] || 'scan' })),
    speakers: rt.speakers.map((s) => ({ ...s, on: state.speakers.includes(s.entityId) })),
    now, last: rt.last, waiting: ((st.waiting || []).length) + line.queue.length, missed: st.missed || 0,
    settings: { output: state.output, streamFormat: state.streamFormat, volume: state.volume, startAt: state.startAt, maxClipS: state.maxClipS, minCallS: state.minCallS, leadMs: state.leadMs, lagMs: state.lagMs, gainDb: state.gainDb },
    stats: line.stats, clipUrl: rt.clipUrl || null, ha: HA.available, mqtt: rt.mqtt, dashboard: state.dashboard, log: logLines.slice(0, 30),
  };
}

// ---------- entities (MQTT discovery) ----------
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const DEVICE = { identifiers: ['radio_monitor_player'], name: 'Radio Monitor', manufacturer: 'radio-monitor', model: 'Player add-on', sw_version: VERSION };

/** Every entity this add-on has: [component, object id, discovery config, state]. */
function entities() {
  const s = snapshot();
  const onOff = (b) => (b ? 'ON' : 'OFF');
  const sw_ = (id, name, icon, on) => ['switch', id, { name, icon, command_topic: `${BASE}/${id}/set`, state_topic: `${BASE}/${id}/state` }, onOff(on)];
  const list = [
    sw_('listening', 'Listening', 'mdi:radio-handheld', s.armed),
    sw_('paused', 'Pause', 'mdi:pause', s.paused),
    ['select', 'mode', { name: 'Mode', icon: 'mdi:playlist-play', options: Object.values(MODES), command_topic: `${BASE}/mode/set`, state_topic: `${BASE}/mode/state` }, MODES[s.mode]],
    ['button', 'skip', { name: 'Skip', icon: 'mdi:skip-next', command_topic: `${BASE}/skip/set` }, null],
    ['button', 'catch_up', { name: 'Catch up', icon: 'mdi:skip-forward', command_topic: `${BASE}/catch_up/set` }, null],
    ['number', 'volume', { name: 'Announcement volume', icon: 'mdi:volume-high', min: 0, max: 100, step: 1, mode: 'slider', command_topic: `${BASE}/volume/set`, state_topic: `${BASE}/volume/state` }, String(s.settings.volume)],
    ['sensor', 'now_playing', { name: 'Now playing', icon: 'mdi:account-voice', state_topic: `${BASE}/now_playing/state`, json_attributes_topic: `${BASE}/now_playing/attributes` },
      s.now ? s.now.channel.slice(0, 250) : 'Idle',
      s.now ? { channel: s.now.channel, talkgroup: s.now.talkgroup, talker: s.now.talker, encrypted: s.now.encrypted, since: new Date(s.now.since).toISOString() } : { channel: null, talkgroup: null, talker: null, encrypted: false, since: null }],
    ['sensor', 'last_call', { name: 'Last call', icon: 'mdi:history', state_topic: `${BASE}/last_call/state`, json_attributes_topic: `${BASE}/last_call/attributes` },
      s.last ? s.last.channel.slice(0, 250) : 'None',
      s.last ? { channel: s.last.channel, talkgroup: s.last.talkgroup, talker: s.last.talker, at: new Date(s.last.at).toISOString() } : { channel: null, talkgroup: null, talker: null, at: null }],
    ['sensor', 'waiting', { name: 'Calls waiting', icon: 'mdi:tray-full', state_topic: `${BASE}/waiting/state`, state_class: 'measurement' }, String(s.waiting)],
    ['binary_sensor', 'connected', { name: 'Switch', device_class: 'connectivity', entity_category: 'diagnostic', state_topic: `${BASE}/connected/state` }, onOff(s.connected)],
  ];
  for (const c of s.channels) list.push(sw_(`ch_${c.id}`, `Channel ${c.label}`, 'mdi:radio-tower', c.on));
  for (const p of s.speakers) list.push(sw_(`sp_${slug(p.entityId.replace(/^media_player\./, ''))}`, `Speaker ${p.name}`, p.group ? 'mdi:speaker-multiple' : 'mdi:speaker', p.on));
  return list;
}

const sent = new Map();          // topic -> payload last published
function pub(topic, payload, force) {
  if (!mq || !mq.connected) return;
  if (!force && sent.get(topic) === payload) return;
  sent.set(topic, payload);
  mq.publish(topic, payload, { retain: true, qos: 0 });
}

/** Discovery for every entity, and the removal of ones that are gone (a channel taken away). */
function publishAll(force) {
  if (!mq || !mq.connected) return;
  const list = entities();
  const ids = [];
  for (const [comp, id, cfg] of list) {
    ids.push(`${comp}/${id}`);
    pub(`homeassistant/${comp}/${BASE}/${id}/config`, JSON.stringify({ ...cfg, unique_id: `${BASE}_${id}`, availability_topic: `${BASE}/status`, device: DEVICE }), force);
  }
  for (const old of state.published || []) {
    if (ids.includes(old)) continue;
    // Not knowing is not the same as gone: a channel's or speaker's entity is only taken
    // away once the list it came from has been read.
    const kind = old.split('/')[1].slice(0, 3);
    if ((kind === 'ch_' && !rt.channelsRead && state.session) || (kind === 'sp_' && !rt.speakersAt)) { ids.push(old); continue; }
    const topic = `homeassistant/${old.replace('/', `/${BASE}/`)}/config`;
    sent.delete(topic); mq.publish(topic, '', { retain: true });
  }
  if (JSON.stringify(state.published) !== JSON.stringify(ids)) { state.published = ids; save(); dashboardSoon(); }
  publishStates(list, force);
}

function publishStates(list, force) {
  for (const [, id, , value, attrs] of list || entities()) {
    if (value != null) pub(`${BASE}/${id}/state`, value, force);
    if (attrs) pub(`${BASE}/${id}/attributes`, JSON.stringify(attrs), force);
  }
}

let pubTimer = null;
function publishSoon() { if (pubTimer) return; pubTimer = setTimeout(() => { pubTimer = null; publishStates(); }, 150); }

function command(id, payload) {
  if (id == null) { sent.clear(); publishAll(true); return; }       // the broker (re)connected
  const on = payload === 'ON';
  if (id === 'listening') arm(on);
  else if (id === 'paused') pause(on);
  else if (id === 'mode') { const m = Object.keys(MODES).find((k) => MODES[k] === payload); if (m) setMode(m); }
  else if (id === 'skip') skip();
  else if (id === 'catch_up') catchUp();
  else if (id === 'volume') { state.volume = Math.max(0, Math.min(100, Math.round(Number(payload) || 0))); save(); publishSoon(); }
  else if (id.startsWith('ch_')) { const ch = id.slice(3); if (rt.channels.some((c) => c.id === ch)) { const n = new Set(rt.selected); if (on) n.add(ch); else n.delete(ch); setChannels(n); } }
  else if (id.startsWith('sp_')) { const sp = rt.speakers.find((p) => `sp_${slug(p.entityId.replace(/^media_player\./, ''))}` === id); if (sp) setSpeaker(sp.entityId, on); }
}

function setSpeaker(entityId, on) {
  const set = new Set(state.speakers);
  if (on) set.add(entityId); else set.delete(entityId);
  state.speakers = Array.from(set); save(); publishSoon();
}

// ---------- the dashboard ----------
async function writeDashboard() {
  const reg = await HA.core('GET', '/api/states');
  // Entity ids are Home Assistant's to choose; find ours by what they publish under.
  const mine = new Map();
  for (const [comp, id, cfg] of entities()) {
    const want = `${comp}.${slug(DEVICE.name)}_${slug(cfg.name)}`;
    if (reg.some((s) => s.entity_id === want)) mine.set(id, want);
  }
  const e = (id) => mine.get(id);
  const have = (ids) => ids.map(e).filter(Boolean);
  const now = e('now_playing'), last = e('last_call');
  const md = [
    now ? `{% if states('${now}') in ['Idle', 'unknown', 'unavailable'] %}Nothing is playing.{% else %}## {{ states('${now}') }}\n{{ state_attr('${now}', 'talkgroup') or '' }}{% if state_attr('${now}', 'talker') %} · {{ state_attr('${now}', 'talker') }}{% endif %}{% endif %}` : '',
    last ? `\n\nLast: {{ states('${last}') }}{% if state_attr('${last}', 'talkgroup') %} · {{ state_attr('${last}', 'talkgroup') }}{% endif %}{% if state_attr('${last}', 'at') %} ({{ relative_time(as_datetime(state_attr('${last}', 'at'))) }} ago){% endif %}` : '',
  ].join('');
  const s = snapshot();
  const cards = [
    { type: 'markdown', title: 'Now playing', content: md },
    { type: 'entities', title: 'Listening', entities: have(['listening', 'mode', 'paused', 'skip', 'catch_up', 'volume', 'waiting', 'connected']) },
    { type: 'entities', title: 'Channels', show_header_toggle: false, entities: have(s.channels.map((c) => `ch_${c.id}`)) },
    { type: 'entities', title: 'Speakers', show_header_toggle: false, entities: have(s.speakers.map((p) => `sp_${slug(p.entityId.replace(/^media_player\./, ''))}`)) },
  ].filter((c) => c.type === 'markdown' || c.entities.length);
  await HA.saveDashboard('radio-monitor', 'Radio Monitor', 'mdi:radio-handheld', { views: [{ title: 'Radio', path: 'radio', icon: 'mdi:radio-handheld', cards }] });
  return cards.reduce((n, c) => n + (c.entities ? c.entities.length : 0), 0);
}

let dashTimer = null;
/** The channels or speakers changed: a dashboard this add-on made is written again. */
function dashboardSoon() {
  if (!state.dashboard) return;
  clearTimeout(dashTimer);
  dashTimer = setTimeout(() => writeDashboard().then((n) => log('dashboard updated,', n, 'entities')).catch((err) => log('dashboard not updated:', err.message)), 8000);
}

// ---------- HTTP ----------
function fromHomeAssistant(req) {
  if (process.env.RMP_OPEN === '1') return true;
  const a = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1' || /^172\.30\.3[23]\./.test(a);
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 100000) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+/g, '/');
  if ((req.method === 'GET' || req.method === 'HEAD') && (p === `/stream/${state.streamKey}.mp3` || p === `/stream/${state.streamKey}.wav`)) {
    const who = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const at = Date.now();
    log(`stream asked for (${req.method}) by ${who}${stream.running ? '' : ', but it is not running'}`);
    if (req.method === 'GET') res.on('close', () => log(`${who} left the stream after ${Math.round((Date.now() - at) / 1000)} s`));
    stream.serve(req, res);
    return;
  }
  const clip = p.match(/^\/clip\/([0-9a-f]{24})\.mp3$/);
  if (clip && (req.method === 'GET' || req.method === 'HEAD')) {
    const c = clips.get(clip[1]);
    if (!c) { log(`a clip that is not there was asked for by ${String(req.socket.remoteAddress || '').replace(/^::ffff:/, '')}`); res.writeHead(404).end(); return; }
    const who = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const at = Date.now();
    log(`clip asked for (${req.method}) by ${who}, ${c.done ? 'complete' : 'still being made'}${req.headers.range ? ', range ' + req.headers.range : ''}`);
    if (req.method === 'GET') res.on('close', () => log(`clip fetched by ${who} ${at - c.createdAt} ms after it began, sent over ${Date.now() - at} ms${res.writableFinished ? '' : ' (the speaker hung up early)'}`));
    c.serve(req, res);
    return;
  }
  if (!fromHomeAssistant(req)) { res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Open this from Home Assistant.'); return; }
  const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(path.join(__dirname, 'public/index.html')));
      return;
    }
    if (req.method === 'GET' && p === '/api/state') { await loadSpeakers(false); json(200, snapshot()); return; }
    if (req.method !== 'POST') { json(404, { error: 'not found' }); return; }
    const b = await readBody(req);
    if (p === '/api/pair') await pair(b.url, b.name);
    else if (p === '/api/pair/cancel') { rt.pairing = null; clearTimeout(pairTimer); }
    else if (p === '/api/unpair') unpair();
    else if (p === '/api/arm') arm(b.on === true);
    else if (p === '/api/pause') pause(b.on === true);
    else if (p === '/api/mode') await setMode(String(b.mode));
    else if (p === '/api/skip') skip();
    else if (p === '/api/catchup') catchUp();
    else if (p === '/api/channel') {
      if (!rt.channels.some((c) => c.id === b.id)) throw new Error('This player does not have that channel.');
      if (typeof b.on === 'boolean') { const n = new Set(rt.selected); if (b.on) n.add(b.id); else n.delete(b.id); await setChannels(n); }
      if (b.role) await setRole(b.id, String(b.role));
    } else if (p === '/api/channels') await setChannels(new Set(b.on === true ? rt.channels.map((c) => c.id) : []));
    else if (p === '/api/speaker') { await loadSpeakers(false); if (!rt.speakers.some((s) => s.entityId === b.entityId)) throw new Error('That speaker is not known.'); setSpeaker(b.entityId, b.on === true); publishAll(); }
    else if (p === '/api/speakers/refresh') { await loadSpeakers(true); publishAll(); }
    else if (p === '/api/settings') {
      const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Number(v))) : d);
      if (b.output !== undefined) setOutput(String(b.output));
      if (b.streamFormat !== undefined && (b.streamFormat === 'wav' ? 'wav' : 'mp3') !== state.streamFormat) {
        const was = state.armed && streaming();
        if (was) arm(false);
        state.streamFormat = b.streamFormat === 'wav' ? 'wav' : 'mp3'; save();
        if (was) arm(true);
      }
      if (b.volume !== undefined) state.volume = Math.round(num(b.volume, 0, 100, state.volume));
      if (b.startAt !== undefined) state.startAt = b.startAt === 'end' ? 'end' : 'start';
      if (b.maxClipS !== undefined) state.maxClipS = Math.round(num(b.maxClipS, 5, 300, state.maxClipS));
      if (b.minCallS !== undefined) state.minCallS = num(b.minCallS, 0, 10, state.minCallS);
      if (b.leadMs !== undefined) state.leadMs = Math.round(num(b.leadMs, 0, 2000, state.leadMs));
      if (b.lagMs !== undefined) state.lagMs = Math.round(num(b.lagMs, 0, 5000, state.lagMs));
      if (b.gainDb !== undefined) state.gainDb = num(b.gainDb, -20, 20, state.gainDb);
      save(); line.set(lineSettings()); publishSoon();
    } else if (p === '/api/stream/start') { if (!(state.armed && streaming())) throw new Error('Switch listening on first, with calls played as a stream.'); await startStreamOnSpeakers();
    } else if (p === '/api/test') { await loadSpeakers(false); json(200, { ok: true, ...(await testSound(b.paced === true)), state: snapshot() }); return; }
    else if (p === '/api/dashboard') {
      if (b.on === false) { state.dashboard = false; save(); } else { const n = await writeDashboard(); state.dashboard = true; save(); log('dashboard written,', n, 'entities'); }
    } else { json(404, { error: 'not found' }); return; }
    json(200, { ok: true, state: snapshot() });
  } catch (e) {
    json(400, { error: String((e && e.message) || e) });
  }
});

// ---------- start ----------
async function main() {
  server.listen(PORT, '0.0.0.0', () => log(`radio-monitor-player ${VERSION} on port ${PORT}${HA.available ? '' : ' (no Home Assistant: nothing will be played)'}`));
  setInterval(() => line.tick(), 100);
  setInterval(() => { clips.sweep(); }, 30000);
  setInterval(() => { if (streaming() && state.armed) publishSoon(); }, 500);
  await loadSpeakers(true);
  try { mq = await HA.mqttConnect(BASE, command, log); rt.mqtt = !!mq; if (!mq) log('no MQTT broker: no entities, the panel still works'); } catch (e) { log('mqtt:', e.message); }
  setInterval(async () => { const before = rt.speakers.map((s) => s.entityId).join(); await loadSpeakers(true); if (before !== rt.speakers.map((s) => s.entityId).join()) publishAll(); }, 5 * 60 * 1000);
  line.arm(state.armed && !streaming());
  if (state.armed && streaming()) stream.start(state.gainDb, state.streamFormat);
  connect();
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { slug };
