'use strict';
/*
 * Home Assistant, from inside an add-on: the core API through the Supervisor (speakers,
 * play_media), the MQTT broker the Supervisor hands out (entities by MQTT discovery), and
 * the websocket API for the one thing REST cannot do (saving a dashboard).
 */
const mqtt = require('mqtt');

const TOKEN = process.env.SUPERVISOR_TOKEN || '';
const CORE = TOKEN ? 'http://supervisor/core' : (process.env.HA_URL || '').replace(/\/$/, '');
const CORE_TOKEN = TOKEN || process.env.HA_TOKEN || '';
const available = !!(CORE && CORE_TOKEN);

async function core(method, path, body) {
  if (!available) throw new Error('Home Assistant is not reachable from here.');
  const r = await fetch(CORE + path, { method, headers: { Authorization: 'Bearer ' + CORE_TOKEN, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`Home Assistant ${method} ${path}: ${r.status} ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { return text; }
}

async function supervisor(path) {
  if (!TOKEN) return null;
  const r = await fetch('http://supervisor' + path, { headers: { Authorization: 'Bearer ' + TOKEN }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) return null;
  const j = await r.json();
  return j && j.data;
}

const ANNOUNCE = 1048576;   // MediaPlayerEntityFeature.MEDIA_ANNOUNCE
const PLAY = 512;           // MediaPlayerEntityFeature.PLAY_MEDIA

/** Media players that can play an announcement over what they are playing, and groups of players. */
async function speakers() {
  const states = await core('GET', '/api/states');
  const out = [];
  for (const s of states) {
    if (!s.entity_id.startsWith('media_player.')) continue;
    const a = s.attributes || {};
    const feat = Number(a.supported_features) || 0;
    const members = Array.isArray(a.entity_id) ? a.entity_id : null;      // a media player group
    if (!(feat & ANNOUNCE) && !(members && (feat & PLAY))) continue;
    out.push({ entityId: s.entity_id, name: a.friendly_name || s.entity_id, group: !!members, members: members || [], state: s.state });
  }
  return out.sort((x, y) => (Number(y.group) - Number(x.group)) || x.name.localeCompare(y.name));
}

/** Play a clip on speakers as an announcement: over what is playing, which is turned down for it. */
function announce(entityIds, url, volume) {
  const data = { entity_id: entityIds, media_content_id: url, media_content_type: 'music', announce: true };
  if (volume > 0) data.extra = { volume: Math.round(volume) };
  return core('POST', '/api/services/media_player/play_media', data);
}

/** Play an endless stream on speakers as their source: it takes the place of what they were playing. */
const playStream = (entityIds, url) => core('POST', '/api/services/media_player/play_media', { entity_id: entityIds, media_content_id: url, media_content_type: 'music', extra: { title: 'Radio Monitor' } });
const stop = (entityIds) => core('POST', '/api/services/media_player/media_stop', { entity_id: entityIds });

/** The address speakers on the network reach this machine at. */
async function lanAddress() {
  try {
    const net = await supervisor('/network/info');
    const ifs = ((net && net.interfaces) || []).filter((i) => i.connected && i.ipv4 && (i.ipv4.address || []).length);
    const pick = ifs.find((i) => i.primary) || ifs.find((i) => i.type === 'ethernet') || ifs[0];
    if (pick) return String(pick.ipv4.address[0]).split('/')[0];
  } catch { /* fall through */ }
  try {
    const cfg = await core('GET', '/api/config');
    if (cfg.internal_url) return new URL(cfg.internal_url).hostname;
  } catch { /* none */ }
  return null;
}

// ---------- MQTT ----------
async function mqttConnect(base, onMessage, log) {
  let url = process.env.MQTT_URL || '';
  const opts = { reconnectPeriod: 5000, will: { topic: `${base}/status`, payload: 'offline', retain: true, qos: 1 } };
  if (!url) {
    const svc = await supervisor('/services/mqtt');
    if (!svc || !svc.host) return null;
    url = `${svc.ssl ? 'mqtts' : 'mqtt'}://${svc.host}:${svc.port || 1883}`;
    if (svc.username) { opts.username = svc.username; opts.password = svc.password; }
  }
  const client = mqtt.connect(url, opts);
  client.on('connect', () => {
    client.publish(`${base}/status`, 'online', { retain: true, qos: 1 });
    client.subscribe(`${base}/+/set`);
    onMessage(null, null);                       // (re)publish everything
  });
  client.on('message', (topic, payload) => {
    const m = topic.match(/\/([^/]+)\/set$/);
    if (m) onMessage(m[1], payload.toString());
  });
  client.on('error', (e) => log('mqtt:', e.message));
  return client;
}

// ---------- websocket (dashboards) ----------
function ws(commands) {
  return new Promise((resolve, reject) => {
    if (!available) { reject(new Error('Home Assistant is not reachable from here.')); return; }
    const sock = new WebSocket(CORE.replace(/^http/, 'ws') + (TOKEN ? '/websocket' : '/api/websocket'));
    const results = []; let id = 0; let i = 0;
    const timer = setTimeout(() => { sock.close(); reject(new Error('Home Assistant did not answer.')); }, 20000);
    const next = () => {
      if (i >= commands.length) { clearTimeout(timer); sock.close(); resolve(results); return; }
      const c = typeof commands[i] === 'function' ? commands[i](results) : commands[i];
      i += 1;
      if (!c) { results.push(null); next(); return; }
      id += 1; sock.send(JSON.stringify({ id, ...c }));
    };
    sock.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.type === 'auth_required') sock.send(JSON.stringify({ type: 'auth', access_token: CORE_TOKEN }));
      else if (m.type === 'auth_ok') next();
      else if (m.type === 'auth_invalid') { clearTimeout(timer); sock.close(); reject(new Error('Home Assistant refused the sign-in.')); }
      else if (m.type === 'result') {
        if (!m.success) { clearTimeout(timer); sock.close(); reject(new Error((m.error && m.error.message) || 'Home Assistant refused.')); return; }
        results.push(m.result); next();
      }
    };
    sock.onerror = () => { clearTimeout(timer); reject(new Error('The connection to Home Assistant failed.')); };
  });
}

/** Create the dashboard if it is not there, and write its cards. */
async function saveDashboard(urlPath, title, icon, config) {
  await ws([
    { type: 'lovelace/dashboards/list' },
    (r) => (r[0].some((d) => d.url_path === urlPath) ? null
      : { type: 'lovelace/dashboards/create', url_path: urlPath, title, icon, show_in_sidebar: true, require_admin: false, mode: 'storage' }),
    { type: 'lovelace/config/save', url_path: urlPath, config },
  ]);
}

module.exports = { available, core, speakers, announce, playStream, stop, lanAddress, mqttConnect, saveDashboard };
