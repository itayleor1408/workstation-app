/* The app and all its content live behind the login. This worker holds the session, adds it to every
   request, and keeps a copy of each clip on the device so it is downloaded once. */
importScripts('config.js');
const BASE = new URL('./', self.location).pathname, CACHE = 'ws-files-1';
const PUBLIC = new Set(['sw.js', 'config.js', 'app.webmanifest', 'icon-180.png', 'icon-512.png', 'login.html']);
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

// ---- small key store ----
const idb = () => new Promise((ok, no) => { const r = indexedDB.open('ws', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
async function kv(mode, fn) { const d = await idb(); try { return await new Promise((ok, no) => { const t = d.transaction('kv', mode), q = fn(t.objectStore('kv')); t.oncomplete = () => ok(q && q.result); t.onerror = t.onabort = () => no(t.error); }); } finally { d.close(); } }
const kget = k => kv('readonly', s => s.get(k)), kset = (k, v) => kv('readwrite', s => v == null ? s.delete(k) : s.put(v, k));

// ---- session ----
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const authCall = (path, body, token) => fetch(`${WS.url}/auth/v1/${path}`, { method: 'POST', headers: { apikey: WS.key, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body || {}) });
const keep = s => kset('session', s && { at: s.access_token, rt: s.refresh_token, exp: Date.now() + (s.expires_in || 3600) * 1000 });
let refreshing = null;
async function token(force) {
  const s = await kget('session'); if (!s) return null;
  if (!force && s.exp - Date.now() > 60000) return s.at;
  refreshing ||= (async () => {
    try { const r = await authCall('token?grant_type=refresh_token', { refresh_token: s.rt });
      if (r.ok) { const n = await r.json(); await keep(n); return n.access_token; }
      if (r.status === 400 || r.status === 401 || r.status === 403) { await kset('session', null); return null; }
      throw new Error('auth ' + r.status);
    } finally { refreshing = null; } })();
  return refreshing;
}
async function api(path, opt = {}) {
  const go = async f => { const t = await token(f); if (!t) return J({ error: 'login' }, 401); return fetch(WS.url + path, { ...opt, headers: { ...(opt.headers || {}), apikey: WS.key, authorization: `Bearer ${t}` }, cache: 'no-store' }); };
  const r = await go(false); return r.status === 401 ? go(true) : r;
}
async function auth(what, req) {
  if (what === 'me') return J({ in: !!(await kget('session')) });
  if (what === 'logout') { const t = await token().catch(() => null); if (t) await authCall('logout?scope=local', {}, t).catch(() => {}); await kset('session', null); await caches.delete(CACHE); return J({ ok: true }); }
  if (what !== 'login') return J({ error: 'unknown' }, 404);
  const { email, password } = await req.json();
  const r = await authCall('token?grant_type=password', { email, password }), d = await r.json().catch(() => ({}));
  if (r.ok && d.access_token) { await keep(d); return J({ ok: true }); }
  return J({ error: d.error_code || d.code || d.msg || 'failed' }, r.status);
}

// ---- notes and answers ----
const enc = encodeURIComponent;
async function db(what, req, u) {
  const p = u.searchParams.get('path') || '';
  if (what === 'get') { const r = await api(`/rest/v1/ws_docs?path=eq.${enc(p)}&select=id,data`); return r.ok ? J({ doc: (await r.json())[0] || null }) : r; }
  if (what === 'list') { const r = await api(`/rest/v1/ws_docs?col=eq.${enc(p)}&select=id,data&order=id&limit=1000`); return r.ok ? J({ docs: await r.json() }) : r; }
  if (what === 'rev') { const r = await api('/rest/v1/rpc/ws_rev', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ c: p }) }); return r.ok ? J({ rev: await r.json() }) : r; }
  const data = await req.json(), i = p.lastIndexOf('/');
  const r = what === 'set'
    ? await api('/rest/v1/ws_docs?on_conflict=path', { method: 'POST', headers: { 'content-type': 'application/json', prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ path: p, col: p.slice(0, i), id: p.slice(i + 1), data, updated_at: new Date().toISOString() }) })
    : await api('/rest/v1/rpc/ws_merge', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ p, patch: data }) });
  return r.ok ? J({ ok: true }) : r;
}

// ---- spoken notes: sound goes to this site's own server, text comes back ----
async function mic(req) {
  const body = await req.text(), go = async f => { const t = await token(f); if (!t) return J({ error: 'login' }, 401);
    return fetch(BASE + '_mic', { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'text/plain' }, body, cache: 'no-store' }); };
  const r = await go(false); return r.status === 401 ? go(true) : r;
}

// ---- files ----
let MAN = null, MANT = 0;
const remote = path => api(`/storage/v1/object/authenticated/${WS.bucket}/${path.split('/').map(enc).join('/')}`);
async function manifest(fresh) {
  if (MAN && Date.now() - MANT < (fresh ? 3000 : 20000)) return MAN;
  try { const r = await remote('manifest.json'); if (r.ok) { MAN = await r.json(); MANT = Date.now(); kset('manifest', MAN).catch(() => {}); } else if (!MAN) MAN = await kget('manifest'); }
  catch (e) { MAN ||= await kget('manifest'); }
  return MAN || {};
}
const TYPES = { html: 'text/html; charset=utf-8', json: 'application/json', mp4: 'video/mp4', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml', mp3: 'audio/mpeg', m4a: 'audio/mp4', js: 'text/javascript' };
const typed = (b, path, more) => new Response(b, { headers: { 'content-type': TYPES[path.split('.').pop().toLowerCase()] || 'application/octet-stream', 'accept-ranges': 'bytes', ...more } });
const inflight = new Map();
async function whole(path, fresh) {           // the full file, from this device if its version did not change
  let m = await manifest(fresh);
  if (!m[path] && m['index.html']) { m = await manifest(true); if (!m[path] && m['index.html']) return new Response('', { status: 404 }); }   // known to be missing: no download
  const v = m[path], c = await caches.open(CACHE), key = `${BASE}_f/${enc(path)}?v=${v || ''}`;
  if (v) { const hit = await c.match(key); if (hit) return hit; }
  if (!inflight.has(key)) inflight.set(key, (async () => { try { const r = await remote(path); if (!r.ok) return { status: r.status };
      const b = await r.blob(); if (v) { try { const old = (await c.keys()).filter(k => k.url.includes(`/_f/${enc(path)}?`)); await Promise.all(old.map(k => c.delete(k))); await c.put(key, typed(b, path)); } catch (e) {} } return { b }; } finally { inflight.delete(key); } })());
  const x = await inflight.get(key); return x.b ? typed(x.b, path) : new Response('', { status: x.status === 400 ? 404 : x.status });
}
// a clip that is not on the device yet: hand it over while it arrives (so the page can show progress) and keep a copy
async function stream(path) {
  let m = await manifest(); if (!m[path]) m = await manifest(true); if (!m[path]) return null;
  const v = m[path], c = await caches.open(CACHE), key = `${BASE}_f/${enc(path)}?v=${v}`;
  if (inflight.has(key) || await c.match(key)) return null;
  const r = await remote(path); if (!r.ok || !r.body || inflight.has(key)) return null;
  const copy = r.clone(), known = r.headers.get('content-length');
  const p = (async () => { try { const b = await copy.blob(); try { const old = (await c.keys()).filter(k => k.url.includes(`/_f/${enc(path)}?`)); await Promise.all(old.map(k => c.delete(k))); await c.put(key, typed(b, path)); } catch (e) {} return { b }; } finally { inflight.delete(key); } })();
  p.catch(() => {}); inflight.set(key, p);
  // the size is not always in the answer, and the progress bar needs it
  const len = known || await Promise.race([api(`/storage/v1/object/info/authenticated/${WS.bucket}/${path.split('/').map(enc).join('/')}`).then(x => x.ok ? x.json() : 0).then(x => x ? String(x.size || '') : ''), new Promise(k => setTimeout(k, 1500, ''))]).catch(() => '');
  return { r: typed(r.body, path, len ? { 'content-length': len } : {}), p };
}
async function file(path, req, ev) {
  if (path.endsWith('.mp4') && !req.headers.get('range')) { const x = await stream(path).catch(() => null); if (x) { ev.waitUntil(x.p.catch(() => {})); return x.r; } }
  const r = await whole(path, path.endsWith('.json')), h = req.headers.get('range'); if (!r.ok) return r;
  if (!h) { const b = await r.blob(); return typed(b, path, { 'content-length': String(b.size) }); }
  const b = await r.blob(), m = /bytes=(\d*)-(\d*)/.exec(h) || [], n = b.size;       // iPhone video needs real partial answers
  let s = m[1] ? +m[1] : Math.max(0, n - +(m[2] || 0)), e = m[1] && m[2] ? Math.min(+m[2], n - 1) : n - 1;
  if (s >= n) return new Response('', { status: 416, headers: { 'content-range': `bytes */${n}` } });
  return new Response(b.slice(s, e + 1), { status: 206, headers: { 'content-type': r.headers.get('content-type'), 'accept-ranges': 'bytes', 'content-range': `bytes ${s}-${e}/${n}`, 'content-length': String(e - s + 1) } });
}
async function page(req) {
  if (!(await kget('session'))) return fetch(req);
  const r = await whole('index.html', true).catch(() => null);
  if (r?.ok) return new Response(r.body, { headers: { 'content-type': TYPES.html, 'cache-control': 'no-store' } });
  return fetch(new URL('login.html' + (await kget('session') ? '?denied' : ''), self.registration.scope));
}
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url); if (u.origin !== location.origin || !u.pathname.startsWith(BASE)) return;
  let path; try { path = decodeURIComponent(u.pathname.slice(BASE.length)); } catch (x) { return; }
  if (PUBLIC.has(path)) return;
  const safe = p => e.respondWith(p.catch(err => J({ error: String(err && err.message || err) }, 503)));
  if (path === '' || path === 'index.html') { if (e.request.mode === 'navigate') e.respondWith(page(e.request).catch(() => fetch(e.request))); return; }
  if (path.startsWith('_auth/')) return safe(auth(path.slice(6), e.request));
  if (path.startsWith('_db/')) return safe(db(path.slice(4), e.request, u));
  if (path === '_mic' && e.request.method === 'POST') return safe(mic(e.request));
  if (e.request.method === 'GET') safe(file(path, e.request, e));
});
