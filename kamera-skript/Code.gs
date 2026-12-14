/**
 * Revier-App: Wildkamera-Fotos (SUPERSIM-Mails) einlesen und auswerten.
 * Läuft kostenlos im Jagd-Google-Konto (script.google.com).
 * Speichert KEINE Bilder – außer kurzzeitig bei unsicheren Fotos zur Prüfung in der App.
 */
const PROJEKT = 'revier-jagd';
const FS = 'https://firestore.googleapis.com/v1/projects/' + PROJEKT + '/databases/(default)/documents';
const LABEL = 'Revier-App verarbeitet';
const BESUCH_MIN = 25;          // Fotos innerhalb von 25 Minuten = ein Besuch (passt zu 10- und 20-Minuten-Sperrzeit)
const SICHER_AB = 0.7;          // darunter: Foto zur Prüfung in die App
const KI_PRO_BESUCH = 3;        // höchstens so viele KI-Abfragen pro Besuch (spart Gratis-Kontingent)
const ARTEN = ['Wildschwein','Reh','Rothirsch','Damhirsch','Fuchs','Dachs','Waschbär','Marderhund','Marder','Feldhase','Wildkaninchen','Katze','Hund','Mensch','Fahrzeug','Vogel','Sonstiges'];

/** Einmal von Hand ausführen: legt den 10-Minuten-Takt an. */
function einrichten() {
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('verarbeiten').timeBased().everyMinutes(10).create();
  verarbeiten();
}

function verarbeiten() {
  const props = PropertiesService.getScriptProperties();
  const key = props.getProperty('GEMINI_KEY');
  if (!key) throw new Error('GEMINI_KEY fehlt in den Skript-Eigenschaften');
  const label = GmailApp.getUserLabelByName(LABEL) || GmailApp.createLabel(LABEL);
  const threads = GmailApp.search('subject:"Kamera:" has:attachment -label:"' + LABEL + '"', 0, 15);
  if (!threads.length) return;
  const kameras = ladeKameras();
  for (const t of threads) {
    for (const m of t.getMessages()) {
      try { einFoto(m, kameras, key); } catch (e) { console.error(e); }
    }
    t.addLabel(label);
  }
}

function einFoto(m, kameras, key) {
  const name = ((m.getSubject().match(/Kamera:\s*(.+)/) || [])[1] || '').trim();
  const att = m.getAttachments().find(a => /^image\//.test(a.getContentType()));
  if (!name || !att) return;
  const k = findeKamera(kameras, name, m.getTo() + ',' + (m.getHeader('Delivered-To') || ''));
  // Spar-Modus: läuft schon ein Besuch mit genug KI-Abfragen, Foto nur dem Besuch zurechnen
  const vorab = Utilities.formatDate(m.getDate(), 'Europe/Berlin', "yyyy-MM-dd'T'HH:mm:ss");
  const vb = (k ? k.revierId : 'ohne') + '_' + (k ? k.einrId : name.replace(/[^\w-]/g, '_')) + '_' + vorab.slice(0, 7);
  const vd = holeDoc('kamstat/' + vb), vl = vd && vd.ev && vd.ev.length ? vd.ev[vd.ev.length - 1] : null;
  if (vl && minuten(vl.e, vorab.slice(0, 16)) >= 0 && minuten(vl.e, vorab.slice(0, 16)) <= BESUCH_MIN + 2 && (vl.kc || 1) >= KI_PRO_BESUCH) {
    vl.e = vorab.slice(0, 16);
    schreibeDoc('kamstat/' + vb, { revierId: vd.revierId, einrId: vd.einrId, kamera: name, monat: vd.monat, ev: vd.ev });
    return;
  }
  let ki = null;
  try { ki = frageKI(key, att); } catch (e) { console.warn('KI-Fehler: ' + e); }
  const zeit = (ki && ki.zeit) || Utilities.formatDate(m.getDate(), 'Europe/Berlin', "yyyy-MM-dd'T'HH:mm:ss");
  const tiere = (ki && ki.tiere || []).filter(x => x && x.art && x.anzahl > 0 && !['Mensch','Fahrzeug'].includes(x.art));
  const sicher = ki ? (ki.sicher || 0) : 0;
  const wetter = k ? holeWetter(k.lat, k.lng, zeit) : {};
  const ev = {
    s: zeit.slice(0, 16), e: zeit.slice(0, 16),
    t: {}, n: 0, ct: ki && typeof ki.temp === 'number' ? ki.temp : null,
    w: wetter.w, ws: wetter.ws, lt: wetter.lt, p: wetter.p, r: wetter.r, c: wetter.c,
    q: (tiere.length && sicher >= SICHER_AB) ? 'auto' : '?'
  };
  tiere.forEach(x => { ev.t[x.art] = Math.max(ev.t[x.art] || 0, Math.round(x.anzahl)); });
  ev.n = Object.values(ev.t).reduce((a, b) => a + b, 0);

  const rid = k ? k.revierId : '', eid = k ? k.einrId : '';
  const monat = zeit.slice(0, 7);
  const bucketId = (rid || 'ohne') + '_' + (eid || name.replace(/[^\w-]/g, '_')) + '_' + monat;
  const doc = holeDoc('kamstat/' + bucketId);
  const liste = doc ? (doc.ev || []) : [];
  const letzter = liste.length ? liste[liste.length - 1] : null;
  let idx;
  if (letzter && minuten(letzter.e, ev.s) >= 0 && minuten(letzter.e, ev.s) <= BESUCH_MIN) {
    Object.keys(ev.t).forEach(a => letzter.t[a] = Math.max(letzter.t[a] || 0, ev.t[a]));
    letzter.n = Object.values(letzter.t).reduce((a, b) => a + b, 0);
    letzter.e = ev.s;
    letzter.kc = (letzter.kc || 1) + 1;
    if (letzter.q === '?' && ev.q === 'auto') letzter.q = 'auto';
    idx = liste.length - 1;
  } else { liste.push(ev); idx = liste.length - 1; }
  schreibeDoc('kamstat/' + bucketId, { revierId: rid, einrId: eid, kamera: name, monat: monat, ev: liste });

  // Unsicher? -> einmal pro Besuch ein Prüf-Eintrag mit Bild (wird nach Prüfung in der App gelöscht)
  if (ki && liste[idx].q === '?' && !liste[idx].pr) {
    const bytes = att.getBytes();
    const prId = bucketId + '_' + liste[idx].s.replace(/[^\d]/g, '');
    schreibeDoc('kamprue/' + prId, {
      revierId: rid, einrId: eid, kamera: name, bucket: bucketId, s: liste[idx].s,
      vorschlag: ev.t, seissiger: (ki && ki.seissiger) || '', hinweis: (ki && ki.hinweis) || '',
      bild: bytes.length < 700000 ? 'data:' + att.getContentType() + ';base64,' + Utilities.base64Encode(bytes) : ''
    });
    liste[idx].pr = prId;
    schreibeDoc('kamstat/' + bucketId, { revierId: rid, einrId: eid, kamera: name, monat: monat, ev: liste });
  }
}

function frageKI(key, att) {
  const modell = PropertiesService.getScriptProperties().getProperty('GEMINI_MODELL') || 'gemini-3.5-flash-lite';
  const prompt = 'Du siehst ein Wildkamerafoto einer Seissiger-Kamera aus Norddeutschland. ' +
    'Unten ist eine schwarze Leiste mit Kameranummer, Datum/Uhrzeit (TT/MM/JJJJ HH:MM:SS) und Temperatur in °C. ' +
    'Die Kamera markiert Tiere eventuell mit einem weißen Rahmen und einer Beschriftung – diese kann falsch oder unvollständig sein. ' +
    'Zähle selbst alle sichtbaren Tiere (auch teilweise verdeckte, Augenreflexe). ' +
    'Antworte NUR mit JSON: {"zeit":"JJJJ-MM-TTTHH:MM:SS","temp":Zahl oder null,"tiere":[{"art":"...","anzahl":Zahl}],"seissiger":"Text der Beschriftung oder leer","sicher":Zahl 0 bis 1,"hinweis":"kurz, deutsch"}. ' +
    'Erlaubte Arten: ' + ARTEN.join(', ') + '. Keine Tiere sichtbar: "tiere":[].';
  const body = { contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: att.getContentType(), data: Utilities.base64Encode(att.getBytes()) } }] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0 } };
  const r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + modell + ':generateContent?key=' + key,
    { method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error(r.getResponseCode() + ' ' + r.getContentText().slice(0, 300));
  const txt = JSON.parse(r.getContentText()).candidates[0].content.parts[0].text;
  return JSON.parse(txt);
}

function holeWetter(lat, lng, zeit) {
  try {
    const u = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lng +
      '&hourly=wind_direction_10m,wind_speed_10m,temperature_2m,pressure_msl,precipitation,cloud_cover&past_days=3&forecast_days=1&timezone=Europe%2FBerlin';
    const h = JSON.parse(UrlFetchApp.fetch(u).getContentText()).hourly;
    const i = h.time.indexOf(zeit.slice(0, 13) + ':00');
    if (i < 0) return {};
    return { w: h.wind_direction_10m[i], ws: h.wind_speed_10m[i], lt: h.temperature_2m[i], p: h.pressure_msl[i], r: h.precipitation[i], c: h.cloud_cover[i] };
  } catch (e) { return {}; }
}

/** Kamera finden: Name + (falls vorhanden) Revier-Kürzel aus der Empfängeradresse (imrevierzuhause+kuerzel@gmail.com). */
function findeKamera(kameras, name, an) {
  const tag = ((an || '').match(/\+([^@\s>,]+)@/) || [])[1];
  let k = kameras.filter(x => x.name === name.toLowerCase());
  if (tag) k = k.filter(x => x.kuerzel && x.kuerzel.toLowerCase() === tag.toLowerCase());
  if (k.length === 1) return k[0];
  if (k.length > 1) console.warn('Kamera „' + name + '“ gibt es in mehreren Revieren – bitte die Revier-Mailadresse (+Kürzel) als Zielmail nutzen.');
  else console.warn('Kamera „' + name + '“' + (tag ? ' (Revier-Kürzel ' + tag + ')' : '') + ' ist in keinem Revier eingetragen.');
  return null;
}

function ladeKameras() {
  const q = { structuredQuery: { from: [{ collectionId: 'einr' }], where: { fieldFilter: { field: { fieldPath: 'kamera' }, op: 'EQUAL', value: { booleanValue: true } } } } };
  const r = UrlFetchApp.fetch(FS + ':runQuery', { method: 'post', contentType: 'application/json', payload: JSON.stringify(q), headers: auth() });
  const rq = { structuredQuery: { from: [{ collectionId: 'reviere' }], select: { fields: [{ fieldPath: 'mailKuerzel' }] } } };
  const rr = UrlFetchApp.fetch(FS + ':runQuery', { method: 'post', contentType: 'application/json', payload: JSON.stringify(rq), headers: auth() });
  const kz = {};
  JSON.parse(rr.getContentText()).forEach(x => { if (x.document) kz[x.document.name.split('/').pop()] = (vonFs(x.document.fields).mailKuerzel || ''); });
  const out = [];
  JSON.parse(r.getContentText()).forEach(x => {
    if (!x.document) return;
    const d = vonFs(x.document.fields), id = x.document.name.split('/').pop();
    if (d.kameraName) out.push({ name: String(d.kameraName).trim().toLowerCase(), revierId: d.revierId, kuerzel: kz[d.revierId] || '', einrId: id, lat: d.lat, lng: d.lng });
  });
  return out;
}

/* ---- Firestore-Helfer ---- */
function auth() { return { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }; }
function holeDoc(pfad) {
  const r = UrlFetchApp.fetch(FS + '/' + pfad, { headers: auth(), muteHttpExceptions: true });
  if (r.getResponseCode() === 404) return null;
  return vonFs(JSON.parse(r.getContentText()).fields || {});
}
function schreibeDoc(pfad, obj) {
  const r = UrlFetchApp.fetch(FS + '/' + pfad, { method: 'patch', contentType: 'application/json', payload: JSON.stringify({ fields: zuFs(obj) }), headers: auth(), muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('Firestore ' + r.getResponseCode() + ': ' + r.getContentText().slice(0, 300));
}
function zuWert(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(zuWert) } };
  return { mapValue: { fields: zuFs(v) } };
}
function zuFs(o) { const f = {}; Object.keys(o).forEach(k => { if (o[k] !== undefined) f[k] = zuWert(o[k]); }); return f; }
function vonWert(v) {
  if ('stringValue' in v) return v.stringValue; if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue; if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null; if ('arrayValue' in v) return (v.arrayValue.values || []).map(vonWert);
  if ('mapValue' in v) return vonFs(v.mapValue.fields || {}); return null;
}
function vonFs(f) { const o = {}; Object.keys(f || {}).forEach(k => o[k] = vonWert(f[k])); return o; }
function minuten(a, b) { return (new Date(b) - new Date(a)) / 60000; }
