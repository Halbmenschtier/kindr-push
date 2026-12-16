#!/usr/bin/env node
/* Kindr · Push-Sender (ohne Pakete, Node 20+)
   Liest die Geräte-Anmeldungen (pushTokens) und die Erinnerungspläne der Kinder (children/{cid}/push/plan) aus Firestore
   und schickt fällige Erinnerungen per Firebase Cloud Messaging. Die Pläne berechnet die App selbst; hier wird nur gesendet.
   Angestoßen alle 5 Minuten von cron-job.org (workflow_dispatch), siehe .github/workflows/push.yml.

   Aufruf: node send.js [--vorlauf 6] [--probe]
     --vorlauf N  Punkte, die in den nächsten N Minuten fällig werden, abwarten und auf die Minute genau senden
     --probe      nichts senden und nichts speichern, nur anzeigen
   Umgebung: FIREBASE_SERVICE_ACCOUNT = JSON des Dienstkontos (Rollen „Cloud Datastore User“ und „Firebase Cloud Messaging API Admin“) */
'use strict';
const crypto = require('crypto');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i < 0 ? d : (process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : true); };
const VORLAUF = Math.min(10, Math.max(0, +arg('vorlauf', 0) || 0));
const PROBE = !!arg('probe', false) || !!process.env.FIRESTORE_EMULATOR_HOST;
const LATE = 30 * 60e3;           // verpasste Punkte bis 30 Min. nachholen
const KEEP = 3 * 864e5;           // Merkliste gesendeter Punkte 3 Tage behalten
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const EMU = process.env.FIRESTORE_EMULATOR_HOST;   // nur für Tests: lokaler Emulator, dann immer mit --probe
function serviceAccount() {
  if (EMU) return { project_id: process.env.FIREBASE_PROJECT || 'demo-kindr' };
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT fehlt (Repository-Secret).');
  return JSON.parse(raw);
}
const SA = serviceAccount();
const PROJECT = process.env.FIREBASE_PROJECT || SA.project_id || 'kindr-117d2';
const BASE = `${EMU ? "http://" + EMU : "https://firestore.googleapis.com"}/v1/projects/${PROJECT}/databases/(default)/documents`;

/* Anmeldung bei Google mit dem Dienstkonto (JWT, ohne Pakete) */
let token = '', tokenUntil = 0;
async function auth() {
  if (EMU) return "owner";
  if (token && Date.now() < tokenUntil) return token;
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url'), now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: SA.client_email, scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })}`;
  const sig = crypto.sign('RSA-SHA256', Buffer.from(unsigned), SA.private_key).toString('base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }) });
  if (!r.ok) throw new Error('Anmeldung bei Google fehlgeschlagen: ' + await r.text());
  const j = await r.json();
  token = j.access_token; tokenUntil = Date.now() + 45 * 60e3;
  return token;
}
const H = async () => ({ Authorization: 'Bearer ' + await auth(), 'Content-Type': 'application/json' });

/* Firestore-Werte in normale Werte umwandeln */
function val(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(val);
  if ('mapValue' in v) return fields(v.mapValue.fields);
  return null;
}
const fields = f => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, val(v)]));
async function getDoc(path) {
  const r = await fetch(`${BASE}/${path}`, { headers: await H() });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Lesen ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return fields((await r.json()).fields);
}
async function listDocs(coll) {
  const out = []; let page = '';
  do {
    const r = await fetch(`${BASE}/${coll}?pageSize=300${page ? '&pageToken=' + page : ''}`, { headers: await H() });
    if (!r.ok) throw new Error(`Liste ${coll}: ${r.status} ${(await r.text()).slice(0, 200)}`);
    const j = await r.json();
    for (const d of j.documents || []) out.push({ id: d.name.split('/').pop(), name: d.name, ...fields(d.fields) });
    page = j.nextPageToken || '';
  } while (page);
  return out;
}

/* Merkliste gesendeter Punkte (pushState/sent, nur für dieses Skript; die App hat keinen Zugriff) */
let sent = {}, sentDirty = false;
async function loadSent() { const d = await getDoc('pushState/sent'); try { sent = JSON.parse((d && d.json) || '{}'); } catch { sent = {}; } }
async function saveSent() {
  if (!sentDirty || PROBE) return;
  const cut = Date.now() - KEEP;
  for (const k of Object.keys(sent)) if (sent[k] < cut) delete sent[k];
  const r = await fetch(`${BASE}/pushState/sent`, { method: 'PATCH', headers: await H(), body: JSON.stringify({ fields: { json: { stringValue: JSON.stringify(sent) } } }) });
  if (!r.ok) console.error('  ! Merkliste speichern: ' + (await r.text()).slice(0, 200)); else sentDirty = false;
}

/* Mitgliedschaft prüfen: Wer kein (gültiges) Mitglied mehr ist, bekommt nichts mehr zu diesem Kind */
const memberCache = new Map();
async function isMember(cid, uid) {
  const k = cid + '|' + uid;
  if (!memberCache.has(k)) memberCache.set(k, getDoc(`children/${cid}/members/${uid}`).then(m => !!m && (!m.until || m.until > Date.now())).catch(() => false));
  return memberCache.get(k);
}
/* Plan eines Kindes (kurz zwischengespeichert, vor dem Senden nach Wartezeit neu gelesen) */
const planCache = new Map();
async function planOf(cid, fresh) {
  const c = planCache.get(cid);
  if (c && !fresh && Date.now() - c.at < 60e3) return c.items;
  const d = await getDoc(`children/${cid}/push/plan`).catch(e => { console.error('  ! ' + e.message); return null; });
  const items = (d && Array.isArray(d.items) ? d.items : []).filter(x => x && x.key && x.kind && +x.at);
  planCache.set(cid, { at: Date.now(), items });
  return items;
}
const quietNow = (tz, at) => { try { const h = +new Intl.DateTimeFormat('de-DE', { hour: 'numeric', hourCycle: 'h23', timeZone: tz || 'Europe/Berlin' }).format(at); return h >= 22 || h < 7; } catch { return false; } };

async function sendPush(dev, msg) {
  if (PROBE) { log('  (Probe) an', dev.id.slice(0, 8), '→', msg.title); return true; }
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${PROJECT}/messages:send`, {
    method: 'POST', headers: await H(),
    body: JSON.stringify({ message: { token: dev.token, data: msg, webpush: { headers: { Urgency: 'high', TTL: '3600' } } } }),
  });
  if (r.ok) return true;
  const t = await r.text();
  if (r.status === 404 || /UNREGISTERED|registration-token-not-registered/.test(t)) {   // Gerät abgemeldet → Anmeldung löschen
    await fetch(`https://firestore.googleapis.com/v1/${dev.name}`, { method: 'DELETE', headers: await H() }).catch(() => {});
    log('  – abgemeldetes Gerät entfernt');
  } else console.error('  ! Senden fehlgeschlagen: ' + t.slice(0, 300));
  return false;
}

async function main() {
  const start = Date.now();
  await loadSent();
  const devices = (await listDocs('pushTokens')).filter(d => d.token && d.uid && Array.isArray(d.kids));
  log(`${devices.length} Gerät(e) angemeldet${PROBE ? ' (Probe)' : ''}`);
  const jobs = [];
  for (const dev of devices) {
    const kinds = new Set(dev.kinds || []);
    for (const cid of dev.kids.slice(0, 10)) {
      if (!await isMember(cid, dev.uid)) continue;
      for (const it of await planOf(cid)) {
        if (!kinds.has(it.kind) || it.at > start + VORLAUF * 60e3 || it.at < start - LATE) continue;
        const key = `${dev.id.slice(0, 16)}|${cid}|${it.key}`;
        if (!sent[key]) jobs.push({ dev, cid, it, key });
      }
    }
  }
  jobs.sort((a, b) => a.it.at - b.it.at);
  let n = 0;
  for (const j of jobs) {
    const wait = j.it.at - Date.now();
    if (wait > 0) { await saveSent(); await new Promise(r => setTimeout(r, wait)); }
    if (sent[j.key]) continue;
    // Plan hat sich vielleicht geändert (z. B. Kind schläft schon, Medikament gegeben): nur senden, wenn der Punkt noch drin ist
    const still = (await planOf(j.cid, wait > 0)).find(x => x.key === j.it.key);
    if (!still) continue;
    sent[j.key] = Date.now(); sentDirty = true;
    if (j.dev.quiet && quietNow(j.dev.tz, still.at)) { log('  Nachtruhe:', still.title); continue; }
    if (await sendPush(j.dev, { title: String(still.title || 'Kindr').slice(0, 80), body: String(still.body || '').slice(0, 160), tag: String(still.key).slice(0, 60) })) { n++; log('  gesendet:', still.title); }
  }
  await saveSent();
  log(`${n} Mitteilung(en) gesendet`);
}
main().catch(e => { console.error('Fehler: ' + e.message); process.exit(1); });
