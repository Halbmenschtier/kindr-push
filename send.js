#!/usr/bin/env node
/* Kindr · Push-Sender (ohne Pakete, Node 20+)
   Liest die Geräte-Anmeldungen (pushTokens) und je Kind Erinnerungsplan und neue Einträge (children/{cid}/push) aus Firestore
   und schickt Fälliges per Firebase Cloud Messaging. Die Pläne berechnet die App selbst; hier wird nur gesendet.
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
const LATE_EV = 60 * 60e3;        // neue Einträge anderer Personen bis 60 Min. nachholen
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
/* Alles, was für ein Kind ansteht: Erinnerungsplan (push/plan) und Mitteilungen über neue Einträge (push/ev_{uid}_{gerät}).
   by = Konto, das eingetragen hat (steckt in der Dokument-Kennung, von den Regeln geprüft). */
async function itemsOf(cid) {
  const docs = await listDocs(`children/${cid}/push`).catch(e => { console.error('  ! Plan lesen: ' + e.message.replace(/children\/\S+/g, 'children/…')); return []; });
  return docs.flatMap(d => {
    const by = d.id === 'plan' ? null : (d.id.match(/^ev_(.+)_[a-z0-9]+$/) || [])[1];
    if (by === undefined) return [];
    return (Array.isArray(d.items) ? d.items : []).filter(x => x && x.key && x.kind && +x.at && /^ev_/.test(x.kind) === !!by).map(x => ({ ...x, by }));
  });
}
/* Hunger, Windel und Beikost nicht senden, solange der Schlaf-Timer läuft. Die App plant sie nach dem Aufwachen neu. */
const HOLD = new Set(['rm_hunger', 'rm_diaper', 'rm_food']);
const HOLD_MAX = 14 * 36e5;       // vergessener Schlaf-Timer blockiert nicht ewig
const asleep = async cid => { const c = await getDoc('children/' + cid).catch(() => null); return !!(c && c.sleepStart && Date.now() - c.sleepStart < HOLD_MAX); };
const quietNow = (tz, at) => { try { const h = +new Intl.DateTimeFormat('de-DE', { hour: 'numeric', hourCycle: 'h23', timeZone: tz || 'Europe/Berlin' }).format(at); return h >= 22 || h < 7; } catch { return false; } };

async function sendPush(dev, msg, kind) {
  if (PROBE) { log('  (Probe) an', dev.id.slice(0, 8), '→', kind, EMU ? msg.title + ' | ' + msg.body : ''); return true; }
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
  const end = Date.now() + VORLAUF * 60e3;
  await loadSent();
  const devices = (await listDocs('pushTokens')).filter(d => d.token && d.uid && Array.isArray(d.kids));
  log(`${devices.length} Gerät(e) angemeldet${PROBE ? ' (Probe)' : ''}`);
  let n = 0;
  // Runde: alles frisch lesen, Fälliges senden, bis zum nächsten Punkt warten (höchstens 1 Min., damit neue Einträge schnell ankommen).
  // Durch das Neulesen fällt weg, was sich inzwischen erledigt hat (z. B. Kind schläft, Medikament gegeben).
  for (;;) {
    const items = new Map(), sleeping = new Map(), now = Date.now();
    let next = Infinity;
    for (const dev of devices) {
      const kinds = new Set(dev.kinds || []);
      for (const cid of dev.kids.slice(0, 10)) {
        if (!await isMember(cid, dev.uid)) continue;
        if (!items.has(cid)) items.set(cid, (await itemsOf(cid)).sort((a, b) => a.at - b.at));
        for (const it of items.get(cid)) {
          if (!kinds.has(it.kind) || it.by === dev.uid || it.at < now - (it.by ? LATE_EV : LATE)) continue;
          const key = `${dev.id.slice(0, 16)}|${cid}|${it.key}`;
          if (sent[key]) continue;
          if (it.at > now) { if (it.at <= end) next = Math.min(next, it.at); continue; }
          if (HOLD.has(it.kind)) {
            if (!sleeping.has(cid)) sleeping.set(cid, await asleep(cid));
            if (sleeping.get(cid)) continue;
          }
          sent[key] = Date.now(); sentDirty = true;
          // Ins Protokoll nur die Art, nie Titel oder Text: Repository und Protokolle sind öffentlich
          if (dev.quiet && quietNow(dev.tz, it.at)) { log('  Nachtruhe:', it.kind); continue; }
          if (await sendPush(dev, { title: String(it.title || 'Kindr').slice(0, 80), body: String(it.body || '').slice(0, 160), tag: String(it.key).slice(0, 60) }, it.kind)) { n++; log('  gesendet:', it.kind); }
        }
      }
    }
    await saveSent();
    if (next === Infinity) break;
    await new Promise(r => setTimeout(r, Math.min(60e3, Math.max(0, next - Date.now()))));
  }
  log(`${n} Mitteilung(en) gesendet`);
}
main().catch(e => { console.error('Fehler: ' + e.message); process.exit(1); });
