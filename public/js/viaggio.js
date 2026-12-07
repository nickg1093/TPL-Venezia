// VIAGGIO GUIDATO («Inizia il viaggio») e I MIEI VIAGGI (viaggi salvati per un giorno e un'ora).
//
// Viaggio guidato: da una soluzione che parte entro 2 ore (o è partita da meno di 10 minuti).
//  · notifiche di sistema per ogni momento (esci, cambio, scendi): Web Push, quindi anche ad app chiusa e a schermo spento
//    (iPhone/iPad: con l'app installata sulla schermata Home, iOS 16.4 o successivo). Senza Web Push l'app avvisa finché resta aperta;
//  · con l'app davanti: schermata «In viaggio» con l'indicazione del momento e il conto alla rovescia, schermo tenuto acceso
//    (Screen Wake Lock, si può spegnere). Nessun browser permette a una pagina web di restare attiva in secondo piano: lì lavorano le notifiche;
//  · aggiornamento in tempo reale solo della corsa che conta adesso, ogni 30 s e solo con l'app davanti (versione leggera di /api/trip);
//  · finisce da solo 20 minuti dopo l'arrivo; «Termina viaggio» annulla anche gli avvisi sul server.
// I miei viaggi: viaggi futuri salvati sul dispositivo (al massimo 10), separati dai preferiti (che sono luoghi e percorsi senza orario);
//  si cancellano da soli dopo l'arrivo.
// Tutto sta nella memoria del dispositivo; i dati letti dalla memoria si ricostruiscono campo per campo (non si fidano di ciò che trovano).
import { esc, icon, badge, api, p2 } from './util.js';
import * as Notify from './notify.js';

const KEY = 'tpl.viaggio', KEY_SAVED = 'tpl.viaggi', KEY_LOCK = 'tpl.viaggio.schermo', MAX_SAVED = 10;
export const START_BEFORE = 120 * 60e3, START_AFTER = 10 * 60e3;   // si può iniziare da 2 h prima a 10 min dopo la partenza
const END_AFTER = 20 * 60e3, TICK_MS = 15000, LIVE_MS = 30000, FRESH_MS = 120000;
const walkMs = l => (Number.isFinite(l.sec) ? l.sec : l.min * 60) * 1000;

// ---- ore di Venezia (Europe/Rome) indipendenti dal fuso del dispositivo ----
let fmt = null;
function romeOff(ms) {                                              // ms (UTC) -> scarto di Roma in ms (+1 h / +2 h)
  try {
    fmt ||= new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Rome', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute) - Math.floor(ms / 60000) * 60000;
  } catch { return 3600e3; }
}
const addDays = (ymd, n) => { const [y, m, d] = ymd.split('-').map(Number), t = new Date(Date.UTC(y, m - 1, d + n)); return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`; };
export function romeMs(ymd, hm) {                                   // '2026-11-16', '08:20' -> istante
  const [y, m, d] = ymd.split('-').map(Number), [h, mi] = hm.split(':').map(Number), base = Date.UTC(y, m - 1, d, h, mi);
  let t = base - romeOff(base); t = base - romeOff(t); return t;
}
export const romeYmd = ms => { const t = new Date(ms + romeOff(ms)); return `${t.getUTCFullYear()}-${p2(t.getUTCMonth() + 1)}-${p2(t.getUTCDate())}`; };
const romeHm = ms => { const t = new Date(ms + romeOff(ms)); return `${p2(t.getUTCHours())}:${p2(t.getUTCMinutes())}`; };
const HM = /^\d{1,2}:\d{2}$/, YMD = /^\d{4}-\d{2}-\d{2}$/;
const apiDay = d => /^\d{8}$/.test(d || '') ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}` : null;
const ROUTE = /^(nav|aut):[A-Za-z0-9_.:|\-/]{1,60}$/, TRIP = /^(nav|aut):[A-Za-z0-9_.:|\-]{1,100}$/;

// ---- istantanea di una soluzione del pianificatore (quello che serve, niente di più) ----
// o: soluzione di /api/percorso · date: 'YYYY-MM-DD' del giorno cercato · from/to: punti (come li salva il pianificatore) · nameOf: id -> nome della fermata
const ll = x => (Number.isFinite(+x?.lat) && Number.isFinite(+x?.lon) && x.lat !== null && x.lon !== null ? { lat: +(+x.lat).toFixed(5), lon: +(+x.lon).toFixed(5) } : {});
export function snapshot(o, { date, from, to, nameOf = null, updatedAt = Date.now(), options = null }) {
  if (!o || !Array.isArray(o.tratte)) return null;
  date = apiDay(o.giornoPartenza) || date;
  if (!YMD.test(date || '')) return null;
  let day = 0, prev = null;
  const at = (hm, calendarDay) => {                                  // i dati precedenti al giorno esplicito usano gli orari in sequenza
    const explicit = apiDay(calendarDay);
    if (explicit) { const result = romeMs(explicit, hm); day = Math.round((Date.parse(explicit) - Date.parse(date)) / 864e5); prev = Number(hm.split(':')[0]) * 60 + Number(hm.split(':')[1]); return result; }
    const [h, m] = String(hm).split(':').map(Number), x = (h % 24) * 60 + m;
    if (prev != null && x < prev - 360) day++;
    prev = x; return romeMs(addDays(date, day), `${p2(h % 24)}:${p2(m)}`);
  };
  const nm = st => String((nameOf && nameOf(st.id)) || st.name || '').slice(0, 80);
  const leaveMs = Number.isFinite(o.partiMs) ? o.partiMs : at(o.parti), legs = [];
  for (const t of o.tratte) {
    if (t.tipo === 'piedi') { legs.push({ t: 'w', min: Math.max(0, Math.round(t.min) || 0), sec: Number.isFinite(t.sec) ? Math.max(0, t.sec) : Math.max(0, Math.round(t.min) || 0) * 60, to: t.a ? nm(t.a) : null }); continue; }
    if (t.tipo !== 'mezzo' || !t.tripId || !t.da?.id || !t.a?.id) continue;
    const dm0 = at(t.da.sched || t.da.exp, t.da.giorno), am0 = at(t.a.sched || t.a.exp, t.a.giorno);
    const dm = Number.isFinite(t.da.schedMs) ? t.da.schedMs : dm0, am = Number.isFinite(t.a.schedMs) ? t.a.schedMs : am0;
    const initial = (x, ms) => { const live = (x.live || x.estimated || x.expMs != null && Number.isFinite(x.delay)) && Number.isFinite(x.expMs) ? x.expMs : null; return { ms, live, liveAt: live != null ? (Number.isFinite(x.sourceAt)?x.sourceAt:x.sourceAt===null?null:updatedAt) : null, initial: live ?? ms }; };
    legs.push({ t: 'r', src: t.src === 'nav' ? 'nav' : 'aut', trip: String(t.tripId).slice(0, 100), line: String(t.line || '').slice(0, 12), color: /^#[0-9a-f]{6}$/i.test(t.color || '') ? t.color : null,
      hs: String(t.headsign || '').slice(0, 80), n: Math.max(1, +t.fermate || 1), pos: Array.isArray(t.pos) ? t.pos.slice(0, 2).map(Number) : null,
      da: { id: t.da.id, name: nm(t.da), hm: t.da.sched || '', ...initial(t.da, dm), ...ll(t.da) }, a: { id: t.a.id, name: nm(t.a), hm: t.a.sched || '', ...initial(t.a, am), ...ll(t.a) }, cancel: !!(t.da.cancel || t.a.cancel), serviceDay: t.giornoServizio || null });
  }
  const arriveMs = Number.isFinite(o.arriviMs) ? o.arriviMs : at(o.arrivi, o.giornoArrivo), rides = legs.filter(l => l.t === 'r');
  if (!rides.length) return null;
  const id = (date + '|' + rides.map(r => r.src + r.trip + '@' + r.da.id).join('>')).replace(/[^A-Za-z0-9_|>@:.-]/g, '').slice(0, 300);
  // famiglia (linee e fermate di salita/discesa) e linee: servono a ritrovare la stessa proposta tra gli «altri orari» (v33.2)
  const fam = typeof o.famiglia === 'string' && o.famiglia.length <= 400 ? o.famiglia : null;
  const rotte = Array.isArray(o.rotte) ? o.rotte.filter(x => typeof x === 'string' && ROUTE.test(x)).slice(0, 6) : [];
  return { v: 1, id, date, from, to, parti: o.parti, arrivi: o.arrivi, minuti: +o.minuti || 0, cambi: +o.cambi || 0, piedi: +o.piedi || 0, leaveMs, arriveMs, legs, options, ...(fam ? { fam } : {}), ...(rotte.length ? { rotte } : {}) };
}
// ricostruzione sicura da memoria
const sstr = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const sid = v => (typeof v === 'string' && /^(nav|aut):[A-Za-z0-9_.:|\-]{1,100}$/.test(v) ? v : null);
const fin = v => (Number.isFinite(v) ? v : null);
function cleanStop(x) { const id = sid(x?.id), ms = fin(x?.ms); return id && ms ? { id, name: sstr(x.name, 80), hm: HM.test(x.hm || '') ? x.hm : romeHm(ms), ms, live: fin(x.live), liveAt: fin(x.liveAt), initial: fin(x.initial) ?? ms, ...ll(x) } : null; }
function cleanEp(e) {
  if (!e || typeof e !== 'object') return null;
  const k = e.kind, lat = fin(+e.lat), lon = fin(+e.lon), label = sstr(e.label, 100);
  if (k === 'me') return { kind: 'me', label: 'La mia posizione', ...(e.lat != null && e.lon != null && lat != null && lon != null ? { lat, lon } : {}) };
  if (k === 'stop' && sid(e.id)) return { kind: 'stop', id: e.id, label, src: e.src === 'nav' ? 'nav' : 'aut', lat, lon };
  if (k === 'zone' && typeof e.key === 'string' && e.key.length < 120) return { kind: 'zone', key: e.key, label, src: e.src === 'nav' ? 'nav' : 'aut', lat, lon };
  if (k === 'point' && lat != null && lon != null) return { kind: 'point', label: label || 'Punto sulla mappa', lat, lon };
  return null;
}
export function clean(s) {
  if (!s || typeof s !== 'object' || s.v !== 1 || typeof s.id !== 'string' || !YMD.test(s.date || '') || !Array.isArray(s.legs)) return null;
  const legs = [];
  for (const l of s.legs.slice(0, 20)) {
    if (l?.t === 'w') legs.push({ t: 'w', min: Math.min(180, Math.max(0, Math.round(+l.min) || 0)), sec: Number.isFinite(l.sec) ? Math.max(0, Math.min(10800, l.sec)) : Math.min(180, Math.max(0, Math.round(+l.min) || 0)) * 60, to: l.to ? sstr(l.to, 80) : null });
    else if (l?.t === 'r') {
      const da = cleanStop(l.da), a = cleanStop(l.a); if (!da || !a || typeof l.trip !== 'string' || !/^[A-Za-z0-9_.:|\-]{1,100}$/.test(l.trip)) return null;
      legs.push({ t: 'r', src: l.src === 'nav' ? 'nav' : 'aut', trip: l.trip, line: sstr(l.line, 12), color: /^#[0-9a-f]{6}$/i.test(l.color || '') ? l.color : null, hs: sstr(l.hs, 80),
        n: Math.max(1, Math.min(200, +l.n || 1)), pos: Array.isArray(l.pos) && l.pos.length === 2 && l.pos.every(Number.isInteger) ? l.pos : null, da, a, cancel: !!l.cancel, serviceDay: /^\d{8}$/.test(l.serviceDay || '') ? l.serviceDay : null, choice: ['boarded','waiting','missed','still','alighted'].includes(l.choice) ? l.choice : null, asked: !!l.asked, passed: !!l.passed, ...(Number.isFinite(l.nextStopAt) && sid(l.nextStop?.id) ? { nextStopAt: l.nextStopAt, nextStopSourceAt:fin(l.nextStopSourceAt), nextStop: { id: l.nextStop.id, name: sstr(l.nextStop.name, 80) } } : {}) });
    }
  }
  const leaveMs = fin(s.leaveMs), arriveMs = fin(s.arriveMs);
  if (!legs.some(l => l.t === 'r') || !leaveMs || !arriveMs || !HM.test(s.parti || '') || !HM.test(s.arrivi || '')) return null;
  return { v: 1, id: s.id.slice(0, 300), date: s.date, from: cleanEp(s.from), to: cleanEp(s.to), parti: s.parti, arrivi: s.arrivi, minuti: Math.max(0, +s.minuti || 0),
    cambi: Math.max(0, +s.cambi || 0), piedi: Math.max(0, +s.piedi || 0), leaveMs, arriveMs, legs, walkStarted: fin(s.walkStarted), options: s.options && typeof s.options === 'object' ? { mezzi: Array.isArray(s.options.mezzi) ? s.options.mezzi.filter(x => x === 'nav' || x === 'aut').slice(0,2) : ['nav','aut'], pref: ['equilibrata','veloce','piedi','cambi'].includes(s.options.pref) ? s.options.pref : 'equilibrata', passo: ['calma','normale','svelta'].includes(s.options.passo) ? s.options.passo : 'normale' } : null,
    ...(typeof s.fam === 'string' && s.fam.length <= 400 ? { fam: s.fam } : {}),
    ...(Array.isArray(s.rotte) && s.rotte.every(x => typeof x === 'string' && ROUTE.test(x)) ? { rotte: s.rotte.slice(0, 6) } : {}),
    ...(s.started ? { started: fin(s.started), viaggio: /^[A-Za-z0-9_-]{6,40}$/.test(s.viaggio || '') ? s.viaggio : null, notif: sstr(s.notif, 300), mode: s.mode === 'push' || s.mode === 'poll' ? s.mode : null } : {}) };
}
const rides = s => s.legs.filter(l => l.t === 'r');
const fromLabel = s => s.from?.label || 'Partenza', toLabel = s => s.to?.label || 'Arrivo';
// si può iniziare adesso? (oggi, da 2 ore prima a 10 minuti dopo la partenza)
export const startable = (s, now = Date.now()) => !!s && prediction(s, now).leave - START_BEFORE <= now && now <= expected(rides(s)[0].da) + START_AFTER && now < prediction(s, now).arrive;

// ---- PROPOSTA ESATTA (v33.2): viaggio salvato e link condiviso portano la firma della soluzione scelta ----
// firma = corse in ordine («nav:NAV_ACTV_656_86>aut:…»): una proposta è la stessa se usa le stesse corse (le fermate di salita possono cambiare
// di poco con il ricalcolo). Con la firma vanno giorno, orari di partenza/arrivo, famiglia (linee e fermate) e linee, per cercarla anche tra
// gli «altri orari» dello stesso percorso.
export const solTrips = o => (o?.tratte || []).filter(t => t.tipo === 'mezzo' && t.tripId).map(t => `${t.src}:${t.tripId}`).join('>');
export const snapTrips = s => rides(s).map(r => `${r.src}:${r.trip}`).join('>');
export function wantOf(s) {
  const R = rides(s);
  return { trips: snapTrips(s), fam: s.fam || null, rotte: s.rotte || [], date: s.date, parti: s.parti, arrivi: s.arrivi, depMs: R[0].da.ms, leaveMs: s.leaveMs,
    linee: R.map(r => r.line).join(' + ') };
}
// parametri del link di una proposta (oltre a «da» e «a», che mette il pianificatore)
export function linkParams(s) {
  const w = wantOf(s), out = { quando: 'partenza', ora: s.parti.replace(':', ''), data: s.date.replace(/-/g, ''), arr: s.arrivi.replace(':', ''), sol: w.trips };
  if (w.fam && w.fam.length <= 300) out.fam = w.fam;
  if (w.rotte.length) out.rotte = w.rotte.join(',');
  return out;
}
// dal link (get: chiave -> valore già limitato in lunghezza) -> want | null; tutto controllato, niente che finisca nell'HTML senza esc
export function parseWant(get) {
  const sol = get('sol'), ora = /^([01]\d|2[0-3])([0-5]\d)$/.exec(get('ora') || ''), dd = /^(\d{4})(\d{2})(\d{2})$/.exec(get('data') || ''), arr = /^([01]\d|2[0-3])([0-5]\d)$/.exec(get('arr') || '');
  if (!sol || !ora || !dd) return null;
  const trips = sol.split('>'); if (!trips.length || trips.length > 6 || !trips.every(t => TRIP.test(t))) return null;
  const fam = get('fam'), rotte = (get('rotte') || '').split(',').filter(x => ROUTE.test(x)).slice(0, 6);
  const date = `${dd[1]}-${dd[2]}-${dd[3]}`, parti = `${ora[1]}:${ora[2]}`;
  return { trips: trips.join('>'), fam: fam && fam.length <= 300 ? fam : null, rotte, date, parti, arrivi: arr ? `${arr[1]}:${arr[2]}` : null, depMs: null, leaveMs: romeMs(date, parti), linee: '' };
}
// come riaprire una proposta: 'passata' (partenza già avvenuta: alternative di adesso), 'adesso' (entro 90 minuti, oggi: ricerca in tempo reale),
// 'orario' (più avanti: ricerca all'orario della proposta)
export function reopenMode(w, now = Date.now()) {
  const dep = w.depMs ?? w.leaveMs;
  if (!Number.isFinite(dep) || dep < now - 60e3) return 'passata';
  return w.leaveMs - now <= 90 * 60e3 ? 'adesso' : 'orario';
}

// ---- etichette di giorno e minuti ----
export function dayLabel(ymd, now = Date.now()) {
  const t = romeYmd(now);
  if (ymd === t) return 'Oggi'; if (ymd === addDays(t, 1)) return 'Domani';
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('it-IT', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
const longDay = ymd => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }); };
const inTxt = (ms, now) => { const m = Math.ceil((ms - now) / 60000); return m <= 0 ? 'ora' : m === 1 ? 'tra 1 min' : m < 60 ? `tra ${m} min` : `tra ${Math.floor(m / 60)} h ${p2(m % 60)}`; };
const walkTxt = m => (m <= 1 ? 'a piedi 1 min' : `a piedi ${m} min`);

// ---- I MIEI VIAGGI ----
function readSaved() { try { const d = JSON.parse(localStorage.getItem(KEY_SAVED) || '[]'); return Array.isArray(d) ? d.map(clean).filter(Boolean) : []; } catch { return []; } }
let saved = readSaved().filter(s => s.arriveMs > Date.now());
const writeSaved = () => { try { localStorage.setItem(KEY_SAVED, JSON.stringify(saved)); return true; } catch { return false; /* solo in memoria */ } };
writeSaved();                                                       // (toglie subito i viaggi passati)
export const savedList = (now = Date.now()) => { const n = saved.length; saved = saved.filter(s => s.arriveMs > now); if (saved.length !== n) writeSaved(); return saved.slice(); };
export const isSaved = id => saved.some(s => s.id === id);
export function toggleSaved(s) {                                    // -> { saved: bool } oppure { error }
  if (isSaved(s.id)) { saved = saved.filter(x => x.id !== s.id); writeSaved(); return { saved: false }; }
  savedList();
  if (saved.length >= MAX_SAVED) return { error: `Hai già ${MAX_SAVED} viaggi salvati: elimina quello che non ti serve più.` };
  const { started, viaggio, notif, mode, ...keep } = s;
  saved.push(keep); saved.sort((a, b) => a.leaveMs - b.leaveMs);
  // v34: memoria del browser piena o bloccata: lo si dice (prima diceva «Salvato» e il viaggio spariva alla riapertura)
  if (!writeSaved()) return { saved: true, volatile: true };
  try { navigator.storage?.persist?.(); } catch { /* facoltativo: chiede al browser di non cancellare da solo i dati del sito */ }
  return { saved: true };
}
export const removeSaved = id => { saved = saved.filter(x => x.id !== id); writeSaved(); };
export const savedById = id => saved.find(s => s.id === id) || null;

// ---- VIAGGIO IN CORSO ----
let J = null, tickT = null, liveT = 0, lock = null, listeners = new Set(), liveErr = 0;
try { J = clean(JSON.parse(localStorage.getItem(KEY) || 'null')); /* Si rivaluta dopo aver aggiornato il feed: l'orario iniziale non chiude il viaggio. */ } catch { J = null; }
const writeJ = () => { try { if (J) localStorage.setItem(KEY, JSON.stringify(J)); else localStorage.removeItem(KEY); } catch { /* solo in memoria */ } };
export const active = () => J;
export const onChange = fn => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = () => { for (const fn of listeners) { try { fn(J); } catch { /* un ascoltatore non blocca gli altri */ } } };
export const lockWanted = () => { try { return localStorage.getItem(KEY_LOCK) !== '0'; } catch { return true; } };
export const lockSupported = () => 'wakeLock' in navigator;
export const lockOn = () => !!lock;
export function setLockWanted(v) { try { localStorage.setItem(KEY_LOCK, v ? '1' : '0'); } catch { /* facoltativo */ } if (v) acquire(); else release(); emit(); }

async function acquire(force = false) {
  if ((!J && !force) || !lockWanted() || !lockSupported() || document.hidden || lock) return;
  try { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => { lock = null; emit(); }); emit(); } catch { lock = null; }
}
// schermo acceso chiesto subito al tocco su «Inizia il viaggio» (alcuni browser lo concedono solo durante un gesto)
export const preLock = () => acquire(true);
export function release() { const l = lock; lock = null; l?.release?.().catch?.(() => {}); }

const randId = () => { const b = new Uint8Array(12); crypto.getRandomValues(b); return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
// avvisi del viaggio: per ogni corsa «esci» o «cambio» (fermata di salita, preavviso = minuti a piedi + margine) e «scendi» (2 min prima)
export function watchItems(s, now = Date.now(), styleOf = () => null) {
  const out = []; let walk = 0, k = 0;
  for (const l of s.legs) {
    if (l.t === 'w') { walk += l.min; continue; }
    const style = styleOf(l.line, l.color, l.src), base = { trip: `${l.src}:${l.trip}`, line: l.line, headsign: l.hs, style };
    if (now < expected(l.da) - 90e3) out.push({ ...base, stop: l.da.id, stopName: l.da.name, ruolo: k === 0 ? 'esci' : 'cambio', walk, lead: Math.min(45, Math.max(2, walk + (k === 0 ? 2 : 3))) });
    if (now < expected(l.a) - 60e3) out.push({ ...base, stop: l.a.id, stopName: l.a.name, ruolo: 'scendi', walk: 0, lead: 2 });
    walk = 0; k++;
  }
  return out.slice(0, 8);
}
// «quando uscire, cambiare e scendere» secondo il viaggio: niente «cambiare» senza cambi, niente «uscire» se si parte già dalla fermata
export function momenti(s) {
  const R = rides(s), walk0 = s.legs.findIndex(l => l.t === 'r') > 0 && s.legs.slice(0, s.legs.findIndex(l => l.t === 'r')).some(l => l.t === 'w' && l.min > 0);
  const m = [walk0 ? 'uscire' : 'salire', ...(R.length > 1 ? ['cambiare'] : []), 'scendere'];
  return m.length === 2 ? m.join(' e ') : m.slice(0, -1).join(', ') + ' e ' + m[m.length - 1];
}
// -> { ok, msg }  (msg: com'è andata con le notifiche, sempre detto chiaramente)
export async function start(s, styleOf) {
  if (J) await end(true);
  J = { ...s, started: Date.now(), viaggio: randId(), notif: '', mode: null };notificationHealth='ok';healthAt=0;liveErr=0;liveT=0;
  writeJ(); startTimers(); acquire(); emit(); refreshLive(true); gpsSync(true);
  const items = watchItems(J, Date.now(), styleOf);
  let msg;
  if (!items.length) msg = 'Il viaggio è già quasi finito: nessun avviso da attivare.';
  else {
    const id = J.viaggio;
    const r = await Notify.startJourney(id, items).catch(e => ({ ok: false, msg: e.message }));
    if (!J || J.viaggio !== id) { await Notify.stopJourney(id, true); return { ok: false, msg: '' }; }                           // terminato nel frattempo
    if (r.ok) {
      J.mode = r.mode;
      msg = r.mode === 'push' ? `Notifiche attive: ti avviso quando ${momenti(J)}, anche con l'app chiusa.` : r.note;
      if (r.made < r.total) msg += ` (${r.total - r.made} ${r.total - r.made === 1 ? 'avviso non attivato' : 'avvisi non attivati'})`;
    } else msg = (r.msg || 'Notifiche non disponibili.') + ' Tieni l\'app aperta: le indicazioni restano qui.';
  }
  J.notif = msg; writeJ(); emit();   // dentro il tocco di «Inizia il viaggio»: il permesso si può chiedere
  return { ok: true, msg };
}
export async function end(quiet = false) {
  if (!J) return;
  const v = J.viaggio; J = null; writeJ(); stopTimers(); release(); gpsStop(); gpsFix = null; gpsHist = []; emit();
  if (v) await Notify.stopJourney(v, quiet);
}

// ---- FASE DEL VIAGGIO: cosa fare adesso (funzione pura, provata nei test) ----
// -> { key, kind, idx, title, when (istante del conto alla rovescia), sub, short, warn? }
// Un solo modello per fasi, etichette, arrivo, alternative e chiusura.
// Una stima scaduta rimane l'ultima stima, non un nuovo orario in tempo reale.
export const expected = x => Number.isFinite(x?.live) ? x.live : x.ms;
export const timeSource = (x, now = Date.now()) => !Number.isFinite(x?.live) ? 'Programmato' : Number.isFinite(x.liveAt) && now - x.liveAt <= FRESH_MS && x.liveAt <= now + 60e3 ? 'Tempo reale' : 'Ultima stima';
export function prediction(s, now = Date.now()) {
  const R = rides(s), first = R[0], last = R.at(-1), segments = [];
  let w = 0, head = 0, prev = null;
  for (const l of s.legs) {
    if (l.t === 'w') { w += walkMs(l); continue; }
    const dep = expected(l.da), arr = expected(l.a);
    if (!prev) head = w;
    const slack = prev ? dep - expected(prev.a) - w : null;
    const connection = slack == null || l.passed || l.choice === 'boarded' || l.choice === 'still' ? null : slack < 0 ? 'persa' : slack < 120e3 ? 'rischio' : null;
    segments.push({ ride: l, dep, arr, walk: w, connection }); prev = l; w = 0;
  }
  const pending=segments.some(x=>x.ride.choice==='waiting'&&x.dep<=now&&!x.ride.passed);
  const problem = segments.find(x => !x.ride.passed && (x.ride.choice === 'missed' || x.ride.choice === 'still' || x.ride.cancel || x.connection === 'persa'));
  const uncertain = segments.some(x => !x.ride.passed && [x.ride.da,x.ride.a].some(y => timeSource(y, now) === 'Ultima stima'));
  return { leave: expected(first.da) - head, arrive: (s.walkStarted ?? expected(last.a)) + w, tail: w, segments, problem, uncertain, pending,
    source: s.walkStarted ? 'Stima camminata' : timeSource(last.a, now) };
}
const rideWarn = (p, k) => {
  const x = p.segments[k], nx = p.segments[k+1], next = x?.connection ? x : nx?.connection ? nx : null;
  if (x?.ride.cancel || nx?.ride.cancel) return 'La corsa risulta soppressa: tocca «Ricalcola da qui» per un’altra soluzione.';
  if (next) return next.connection === 'persa' ? 'Coincidenza persa secondo le stime, considerando il tratto a piedi. Ricalcola da qui.' : 'Coincidenza a rischio: margine ridotto, considerando il tratto a piedi.';
  return null;
};
export function phase(s, now = Date.now()) {
  const p = prediction(s, now), R = rides(s);
  for (let k = 0; k < R.length && !s.walkStarted; k++) {
    const { ride:l, dep, arr, walk } = p.segments[k], w = Math.round(walk/60000), warn = rideWarn(p,k);
    if (l.passed) continue;
    if (l.choice === 'missed') return {key:'perso'+k,kind:'sali',idx:k,title:'Hai perso la linea '+l.line,when:null,sub:'Cerca una nuova soluzione dalla tua posizione o dalla fermata.',short:'Mezzo perso',warn};
    if (l.choice === 'still') return {key:'ancora'+k,kind:'scendi',idx:k,title:'Sei ancora a bordo',when:l.nextStopAt>now&&now-l.nextStopSourceAt<=FRESH_MS?l.nextStopAt:null,sub:l.nextStopAt>now&&now-l.nextStopSourceAt<=FRESH_MS&&l.nextStop ? 'Prossima fermata utile: '+l.nextStop.name : 'Scendi alla prossima fermata utile, poi ricalcola.',short:'Discesa mancata',warn};
    if (l.cancel) return {key:'soppressa'+k,kind:'sali',idx:k,title:'Linea '+l.line+' · corsa soppressa',when:null,sub:'Cerca un’alternativa.',short:'Corsa soppressa',warn};
    if (l.choice === 'waiting' || l.choice !== 'boarded' && now < dep) {
      const leave = p.leave, lineTxt = 'linea '+l.line+(l.hs?' per '+l.hs:'');
      if (k===0 && walk>0 && now < leave-60e3 && l.choice !== 'waiting') return {key:'esci'+k,kind:'esci',idx:k,title:'Esci alle '+romeHm(leave),when:leave,sub:walkTxt(w)+' fino a '+l.da.name+', poi '+lineTxt+' alle '+romeHm(dep),short:'Esci '+inTxt(leave,now),warn};
      const title = l.choice === 'waiting' && dep <= now ? 'In attesa della linea '+l.line : (k?'Cambio: linea ':'Linea ')+l.line+' alle '+romeHm(dep);
      return {key:(k?'cambio':'sali')+k,kind:k?'cambio':'sali',idx:k,title,when:dep>now?dep:null,sub:(k&&walk>0?walkTxt(w)+' fino a ':walk>0?'Vai a ':'Da ')+l.da.name+(l.hs?' · direzione '+l.hs:''),short:'Linea '+l.line+' '+(dep>now?inTxt(dep,now):'in attesa'),warn};
    }
    if (now < arr) {
      const soon=arr-now<=3*60e3, confirmed=l.choice==='boarded';
      return {key:'bordo'+k,kind:soon?'scendi':'bordo',idx:k,title:confirmed?(soon?'Scendi a '+l.a.name:'Sei sulla linea '+l.line):(soon?'Discesa prevista a '+l.a.name:'Linea '+l.line+' · viaggio previsto'),when:arr,
        sub:(confirmed?'Scendi a ':'Se sei a bordo, scendi a ')+l.a.name+' alle '+romeHm(arr)+(l.hs?' · direzione '+l.hs:''),short:'Discesa '+inTxt(arr,now),warn};
    }
    if(l.choice==='boarded') return {key:'discesa-verifica'+k,kind:'scendi',idx:k,title:'Sei sceso a '+l.a.name+'?',when:null,sub:'Conferma la discesa o indica che sei ancora a bordo.',short:'Conferma discesa',warn};
    // Non si assume che un utente che ha dichiarato di attendere sia salito.
    if (p.segments[k+1]?.connection === 'persa' && !R[k+1].passed && R[k+1].choice !== 'boarded') return {key:'cambio-perso'+(k+1),kind:'cambio',idx:k+1,title:'Coincidenza persa secondo le stime',when:null,sub:'Ricalcola da qui per trovare una nuova soluzione.',short:'Coincidenza persa',warn:rideWarn(p,k)};
  }
  if (p.problem) return {key:'problema',kind:'sali',idx:Math.max(0,R.indexOf(p.problem.ride)),title:'Viaggio da verificare',when:null,sub:'Ricalcola da qui o termina il viaggio.',short:'Viaggio da verificare',warn:rideWarn(p,R.indexOf(p.problem.ride))};
  if (p.tail>0 && now<p.arrive) return {key:'piedi',kind:'piedi',idx:R.length,title:'Ultimo tratto a piedi',when:p.arrive,sub:walkTxt(Math.round(p.tail/60000))+' fino a '+toLabel(s)+' · arrivo alle '+romeHm(p.arrive),short:'Quasi arrivato'};
  return {key:'fine',kind:'fine',idx:R.length,title:'Arrivo previsto raggiunto',when:null,sub:toLabel(s)+' · termina il viaggio se sei arrivato',short:'Arrivo previsto'};
}
export const phaseNow = () => J ? phase(J) : null;
export function altNeed(s, now = Date.now()) {
  if (!s) return null;
  const p=prediction(s,now), ph=phase(s,now);
  if (ph.kind==='fine'||ph.kind==='piedi') return null;
  if (p.problem) return {why:p.problem.ride.cancel?'soppressa':p.problem.connection==='persa'?'cambio':'perso',arrive:Infinity};
  return p.arrive-s.arriveMs>=8*60e3?{why:'ritardo',arrive:p.arrive}:null;
}
export function boardingChoice(s, idx, choice) {
  const r=rides(s)[idx];
  if (!r || r.cancel || !['boarded','waiting','missed','still','alighted','ask'].includes(choice)) return false;
  if(choice==='ask') r.asked=true;
  else {r.choice=choice; r.asked=false; if(choice==='still'){s.walkStarted=null;r.passed=false;} if(choice==='boarded') { s.walkStarted=null; for(const prev of rides(s).slice(0,idx)) prev.passed=true; } if(choice==='alighted') {r.passed=true;if(idx===rides(s).length-1&&prediction(s).tail>0)s.walkStarted=Date.now();} }
  return true;
}
export function chooseBoarding(idx, choice) {
  if(!J) return false;
  if(choice==='walking') { const last=rides(J).at(-1); if(phase(J).kind!=='piedi'||!last)return false;last.passed=true;last.choice='alighted';J.walkStarted=Date.now();writeJ();emit();return true; }
  if(!boardingChoice(J,idx,choice)) return false;
  if(choice==='missed') {const id=J.viaggio; Notify.stopJourney(id,true).catch(()=>{}); J.mode=null; J.notif='Mezzo perso: avvisi del percorso precedente annullati.';}
  writeJ(); emit(); refreshLive(true); return true;
}
export function canAutoEnd(s, now=Date.now()) {
  const p=prediction(s,now);
  return !!rides(s).at(-1)?.passed&&!p.problem&&!p.uncertain&&phase(s,now).kind==='fine'&&now>p.arrive+END_AFTER;
}
function advance(s,now) {
  const ph=phase(s,now), p=prediction(s,now);
  // Solo passaggi comunicati dal feed (o confermati dal passeggero) rendono definitivo il progresso.
  for(let i=0;i<ph.idx;i++) {
    const r=rides(s)[i];if(r&&r.reportPassed&&!r.choice)r.passed=true;
  }
  const last=rides(s).at(-1);
  if(!p.problem&&last.passed&&p.tail>0&&(ph.kind==='piedi'||ph.kind==='fine')&&!s.walkStarted)s.walkStarted=expected(last.a);
}

// ---- POSIZIONE DURANTE IL VIAGGIO (v33.2): GPS solo quando serve, mai a bordo né ad app nascosta ----
// Serve a piedi verso la fermata di partenza (5 minuti prima di uscire), nei cambi a piedi e negli ultimi minuti prima della discesa (per dire
// quanto manca alla fermata). A bordo e con l'app nascosta è spento: lì lavorano gli orari in tempo reale e le notifiche del server.
// La posizione resta sul telefono (non va mai al server). Si accende da sola solo se il permesso c'è già o se l'hai attivata tu con un tocco.
const KEY_GPS = 'tpl.viaggio.gps', GPS_OPTS = { enableHighAccuracy: true, maximumAge: 15000, timeout: 20000 };
let gpsGeneration=0, gpsId = null, gpsFix = null, gpsHist = [], gpsPerm = null, gpsErr = null, gpsEmitAt = 0;
export const gpsSupported = () => typeof navigator !== 'undefined' && 'geolocation' in navigator;
export const gpsWanted = () => { try { return localStorage.getItem(KEY_GPS) !== '0'; } catch { return true; } };
const distM = (a, b) => Math.hypot((a.lat - b.lat) * 111320, (a.lon - b.lon) * 111320 * Math.cos(a.lat * Math.PI / 180));
// fermata a cui si va adesso e se il GPS serve in questa fase (funzione pura, provata nei test)
export function gpsTarget(s, ph, now = Date.now()) {
  if (!s || !ph) return null;
  const R = rides(s), first = s.legs.findIndex(l => l.t === 'r'), walk0 = s.legs.slice(0, first).some(l => l.t === 'w' && l.min > 0);
  if (ph.kind === 'esci') return ph.when - now <= 5 * 60e3 ? { stop: R[0].da, why: 'verso la fermata' } : null;
  if (ph.kind === 'sali' && R[ph.idx] && !R[ph.idx].cancel && R[ph.idx].choice !== 'missed') return (ph.when && ph.when-now>5*60e3) ? null : { stop: R[ph.idx].da, why: 'verso la fermata' };
  if (ph.kind === 'cambio') {
    if(!R[ph.idx]||R[ph.idx].choice==='missed')return null;
    let i = s.legs.indexOf(R[ph.idx]) - 1, w = 0; while (i >= 0 && s.legs[i].t === 'w') w += s.legs[i--].min;
    return w > 0 ? { stop: R[ph.idx].da, why: 'verso la fermata del cambio' } : null;
  }
  if (ph.kind === 'scendi') return { stop: R[ph.idx].a, why: 'per la discesa' };
  const c = checkRide(s, now);                                       // v34: pochi minuti dopo la partenza e dopo la discesa, per un controllo
  if (c) return { stop: c.stop, why: c.kind === 'salita' ? 'per controllare la salita' : 'per controllare la discesa', check: c.kind };
  return null;                                                       // a bordo e ultimo tratto a piedi (dopo i controlli), arrivato: spento
}
// ---- CONTROLLI SUL CAMPO CON LA POSIZIONE (v34): solo suggerimenti, mai azioni automatiche ----
// salita: fino a 4 minuti dopo la partenza (prevista o in tempo reale) si guarda se sei ancora al pontile/alla fermata (mezzo perso, in ritardo
// o che non si è fermato); discesa: fino a 6 minuti dopo l'arrivo si guarda se ti allontani più in fretta di chi cammina (discesa mancata).
const SALITA_MS = 4 * 60e3, DISCESA_MS = 6 * 60e3;
export function checkRide(s, now = Date.now()) {
  if (!s) return null;
  const R = rides(s), t = expected;
  for (let k = 0; k < R.length; k++) { const dep = t(R[k].da); if (!R[k].choice && !R[k].cancel && now >= dep && now < dep + SALITA_MS && now < t(R[k].a)) return { kind: 'salita', k, stop: R[k].da, since: now - dep }; }
  for (let k = R.length - 1; k >= 0; k--) { const arr = t(R[k].a); if (now >= arr && now < arr + DISCESA_MS) return { kind: 'discesa', k, stop: R[k].a, since: now - arr }; }
  return null;
}
// fixes: ultime posizioni (la più recente in fondo). Servono almeno due letture recenti e precise, a 8 s o più di distanza, tutte d'accordo:
// un salto isolato del GPS non basta.
export function gpsWarn(s, fixes, now = Date.now()) {
  const c = checkRide(s, now); if (!c || !Number.isFinite(c.stop?.lat)) return null;
  const ok = (fixes || []).filter(f => f && now - f.at >= 0 && now - f.at <= 60e3 && f.acc > 0 && f.acc <= 100);
  if (ok.length < 2 || ok[ok.length - 1].at - ok[0].at < 8e3) return null;
  const l = rides(s)[c.k], d = f => distM(f, c.stop), t0 = now - c.since;
  if (c.kind === 'salita') {
    if (c.since < 90e3 || !ok.every(f => f.acc <= 50 && d(f) <= Math.max(80, f.acc))) return null;
    return `Sei ancora a ${c.stop.name}? Se la linea ${l.line} non è passata può essere in ritardo o non fermarsi; se l'hai persa, tocca «Ricalcola da qui».`;
  }
  if (c.since < 60e3) return null;
  const lim = f => 300 + 150 * Math.max(0, f.at - t0) / 60e3;       // a piedi ci si allontana al massimo di ~85 m al minuto: margine ampio
  if (!ok.every(f => d(f) - f.acc > lim(f))) return null;
  const m = Math.round(d(ok[ok.length - 1]) / 50) * 50;
  return `Sei a circa ${m >= 1000 ? (m / 1000).toFixed(1).replace('.', ',') + ' km' : m + ' m'} da ${c.stop.name}: se non sei sceso, scendi alla prossima fermata e tocca «Ricalcola da qui».`;
}

function gpsStop() { gpsGeneration++; if (gpsId != null) { try { navigator.geolocation.clearWatch(gpsId); } catch { /* niente */ } gpsId = null; } }
async function gpsPermState() {
  try { const p = await navigator.permissions?.query?.({ name: 'geolocation' }); gpsPerm = p?.state || null; if(gpsPerm==='denied'){gpsStop();gpsFix=null;gpsHist=[];gpsErr='negato';} if (p) p.onchange = () => { gpsPerm=p.state; if(p.state==='denied'){ gpsStop(); gpsFix=null; gpsHist=[]; gpsErr='negato'; emit(); } }; } catch { gpsPerm = null; }
  return gpsPerm;
}
function gpsStart() {
  if (gpsId != null || !gpsSupported()) return;
  const generation=++gpsGeneration;
  gpsId = navigator.geolocation.watchPosition(pos => {
    if(generation!==gpsGeneration)return;
    const c = pos.coords; if (!gpsWanted() || gpsId == null || !Number.isFinite(c.latitude) || !Number.isFinite(c.longitude) || !Number.isFinite(pos.timestamp)) return;
    gpsFix = { lat: c.latitude, lon: c.longitude, acc: c.accuracy, at: pos.timestamp }; gpsErr = null;
    gpsHist = [...gpsHist.filter(f => gpsFix.at - f.at <= 60e3), gpsFix].slice(-4);
    const check=J&&checkRide(J); if(check?.kind==='salita'&&gpsWarn(J,gpsHist)) { rides(J)[check.k].asked=true; writeJ(); }
    if (Date.now() - gpsEmitAt > 10000) { gpsEmitAt = Date.now(); emit(); }   // al massimo un ridisegno ogni 10 s
  }, err => { if(generation!==gpsGeneration)return;gpsErr = err.code === 1 ? 'negato' : 'assente'; if (err.code === 1) { gpsPerm='denied'; gpsFix=null; gpsHist=[]; gpsStop(); try { localStorage.setItem(KEY_GPS, '0'); } catch { /* niente */ } } emit(); }, GPS_OPTS);
}
// accende o spegne secondo la fase (chiamata a ogni passo del viaggio); gesto = true se viene da un tocco (può chiedere il permesso)
async function gpsSync(gesto = false) {
  const ph = J ? phase(J) : null, tgt = J && !document.hidden && gpsWanted() && gpsSupported() ? gpsTarget(J, ph) : null;
  if (!tgt) { gpsStop(); return; }
  if (!gesto && (await gpsPermState()) !== 'granted') return;
  if (!J || document.hidden || !gpsWanted()) return;   // senza permesso già dato si aspetta un tocco
  gpsStart();
}
export function setGpsWanted(v) { try { localStorage.setItem(KEY_GPS, v ? '1' : '0'); } catch { /* facoltativo */ } gpsErr = null; if (v) gpsSync(true); else { gpsStop(); gpsFix=null; gpsHist=[]; } emit(); }
// riga per la schermata: stato del GPS e distanza dalla fermata
export function gpsLine(s = J, now = Date.now()) {
  if (!s || !gpsSupported()) return '';
  if(gpsPerm==='denied')return 'Posizione non permessa: la puoi consentire dalle impostazioni del browser.';
  if (!gpsWanted()) return gpsErr === 'negato' ? 'Posizione non permessa: la puoi consentire dalle impostazioni del browser.' : 'Posizione spenta per questo viaggio.';
  const tgt = gpsTarget(s, phase(s, now), now);
  if (!tgt) return 'Posizione in pausa: a bordo e con l\'app chiusa non serve. Si riaccende a piedi verso la fermata, prima di scendere e per pochi minuti dopo salita e discesa.';
  if (gpsId == null) return `Posizione: si accende ${tgt.why} quando il permesso è concesso.`;
  if (!gpsFix || now - gpsFix.at > 60e3) return `Posizione accesa ${tgt.why}: cerco il segnale…`;
  if (!Number.isFinite(tgt.stop.lat)) return `Posizione accesa ${tgt.why}.`;
  if(!Number.isFinite(gpsFix.acc)||gpsFix.acc>100||gpsFix.acc<=0)return 'Posizione imprecisa: attendo un rilevamento migliore.';
  const d = Math.round(distM(gpsFix, tgt.stop) / 10) * 10;
  return d <= Math.max(60, gpsFix.acc) ? `Sei a ${tgt.stop.name}.` : `Sei a circa ${d >= 1000 ? (d / 1000).toFixed(1).replace('.', ',') + ' km' : d + ' m'} da ${tgt.stop.name}.`;
}
export const gpsOn = () => gpsId != null;
// v34: posizione del viaggio recente e precisa (per «Ricalcola da qui» quando la mappa non ha la tua posizione), altrimenti null
export function validFix(f, now=Date.now()) {
  return !!f && Number.isFinite(f.lat) && Number.isFinite(f.lng) && Number.isFinite(f.accuracy) && f.accuracy>0 && f.accuracy<=100 && Number.isFinite(f.at) && now-f.at>=0 && now-f.at<=60000;
}
export function bestFix(fixes, now=Date.now()) {
  return fixes.filter(f=>validFix(f,now)).sort((a,b)=>b.at-a.at||a.accuracy-b.accuracy)[0]||null;
}
export const lastFix = (now=Date.now()) => {
  const f=gpsWanted() && gpsPerm!=='denied' && gpsFix ? {lat:gpsFix.lat,lng:gpsFix.lon,accuracy:gpsFix.acc,at:gpsFix.at}:null;
  return validFix(f,now)?f:null;
};
export const positionPermission = gpsPermState;
export function requestFix(signal) {
  return new Promise(resolve=>{
    let done=false, timer;
    const finish=r=>{if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);resolve(r);};
    const cancel=()=>finish({error:'annullata'});
    if(signal?.aborted) return cancel();
    if(!gpsSupported()) return finish({error:'non supportata'});
    signal?.addEventListener('abort',cancel,{once:true});
    timer=setTimeout(()=>finish({error:'tempo scaduto'}),12000);
    try {navigator.geolocation.getCurrentPosition(p=>{
      const f={lat:p.coords.latitude,lng:p.coords.longitude,accuracy:p.coords.accuracy,at:p.timestamp};
      finish(validFix(f)?{fix:f}:{error:'posizione imprecisa o non recente'});
    },e=>finish({error:e.code===1?'permesso negato':e.code===3?'tempo scaduto':'segnale non disponibile'}),{enableHighAccuracy:true,maximumAge:0,timeout:11000});}
    catch {finish({error:'posizione non disponibile'});}
  });
}

// ---- aggiornamento in tempo reale della corsa che conta adesso ----
let liveBusy=false, notificationHealth='ok', healthAt=0;
async function checkNotificationHealth(){if(!J||Date.now()-healthAt<30000)return;healthAt=Date.now();const j=J;const h=await Notify.health().catch(()=> 'perso');if(J===j&&h!==notificationHealth){notificationHealth=h;emit();}}
async function refreshLive(force=false) {
  if(!J||document.hidden||liveBusy)return;
  if(!force&&Date.now()-liveT<LIVE_MS*(1+Math.min(liveErr,4)))return;
  const j=J, now=Date.now(), R=rides(j), relevant=R.filter(r=>!r.passed||r.choice==='still'||now-expected(r.a)<DISCESA_MS).filter(r=>r.da.ms-now<=90*60e3);
  if(!relevant.length)return;
  liveBusy=true; liveT=now;
  try {
    let bad=false;
    for(const r of relevant) {
      try {
        const d=await api('/api/trip?id='+encodeURIComponent(r.src+':'+r.trip)+'&lite=1');
        if(J!==j)return;
        if(!d||d.error)throw Error('dato non disponibile');
        const st=Array.isArray(d.stops)?d.stops:[], pick=(x,k)=>r.pos&&st[r.pos[k]]?.id===x.id?st[r.pos[k]]:st.find(y=>y.id===x.id);
        const dateMatches=r.serviceDay&&d.serviceDate?r.serviceDay===d.serviceDate:Math.abs(Date.now()-r.da.ms)<18*3600e3;
        const sourceFresh=dateMatches&&d.live!==false&&d.detected!==false&&Number.isFinite(d.sourceAt)&&Date.now()-d.sourceAt<=FRESH_MS&&d.sourceAt<=Date.now()+60e3;
        if(sourceFresh&&d.cancelled)r.cancel=true;
        const fresh=sourceFresh&&!d.stale;
        if(fresh) {
          r.cancel=!!d.cancelled||!!pick(r.da,0)?.skipped||!!pick(r.a,1)?.skipped;
          for(const [x,k] of [[r.da,0],[r.a,1]]) {
            const y=pick(x,k);
            if(r.passed)continue;
            if(y?.state!=='passed'&&Number.isFinite(y?.expMs)) { x.live=y.expMs;x.liveAt=d.sourceAt; }
            else if(y?.state==='passed'&&Number.isFinite(y.actualMs)) {x.live=y.actualMs;x.liveAt=d.sourceAt;}
          }
          const dest=pick(r.a,1);r.reportPassed=dest?.state==='passed'; const next=st.find((x,k)=>k>(r.pos?.[1]??st.indexOf(dest))&&x.state!=='passed'&&!x.skipped&&Number.isFinite(x.expMs)&&x.expMs>Date.now());
          r.nextStop=next?{id:next.id,name:next.name}:null;r.nextStopAt=next?.expMs??null;r.nextStopSourceAt=next?d.sourceAt:null;
        } else {
          // L'assenza del feed non annulla un ritardo o una soppressione già osservati.
          r.reportPassed=false; r.nextStop=null;r.nextStopAt=null;
          for(const x of [r.da,r.a])if(!r.passed&&Number.isFinite(x.live))x.liveAt=null;
        }
      } catch {bad=true; r.reportPassed=false; r.nextStop=null;r.nextStopAt=null;for(const x of [r.da,r.a])if(!r.passed&&Number.isFinite(x.live))x.liveAt=null;}
    }
    if(J===j){liveErr=bad?liveErr+1:0;advance(j,Date.now());writeJ();emit();}
  } finally {liveBusy=false;}
}
function tick() {
  if(!J){gpsStop();return stopTimers();}
  const now=Date.now();
  // Prima si aggiorna la previsione; la chiusura usa l'ultimo arrivo e non quello iniziale.
  advance(J,now); writeJ();
  if(canAutoEnd(J,now)&&!liveBusy){end(true);return;}
  gpsSync();emit();refreshLive();checkNotificationHealth();
}
function startTimers() { stopTimers(); if (J && !document.hidden) tickT = setInterval(tick, TICK_MS); }
function stopTimers() { clearInterval(tickT); tickT = null; }
document.addEventListener('visibilitychange', () => {
  if (!J) return;
  if (document.hidden) { stopTimers(); gpsStop(); return; }         // in secondo piano lavorano le notifiche: nessun timer, nessuna richiesta, niente GPS
  startTimers(); acquire(); refreshLive(true); gpsSync(); checkNotificationHealth(); emit();
});
// schermo acceso non concesso (alcuni browser lo danno solo dopo un tocco): si riprova al primo tocco sulla pagina
document.addEventListener('pointerdown', () => { if (J && !lock && lockWanted()) acquire(); }, { passive: true, capture: true });
if (J) { startTimers(); setTimeout(() => { acquire(); refreshLive(true); emit(); }, 1500); }

// ---- SCHERMATA «IN VIAGGIO» ----
function stepsHtml(s, ph, now) {
  const out = [];
  const p=prediction(s,now), display=(x)=>esc(romeHm(expected(x)))+' <small class="vg-live">'+esc(timeSource(x,now))+(expected(x)!==x.ms?' · da '+romeHm(x.ms):'')+'</small>';
  out.push(`<li class="vg-s${now >= p.leave ? ' done' : ''}"><span class="vg-st">${esc(romeHm(p.leave))}</span><span>Partenza · ${esc(fromLabel(s))}</span></li>`);
  let k = 0;
  for (const l of s.legs) {
    if (l.t === 'w') { out.push(`<li class="vg-s walk"><span class="vg-st">${icon('walk', 'sm')}</span><span>${esc(walkTxt(l.min))}${l.to ? ' fino a ' + esc(l.to) : ''}</span></li>`); continue; }
    const doneDep = l.passed || l.choice === 'boarded' || l.choice === 'still', doneArr = !!l.passed, cur = ph.idx === k;
    
    out.push(`<li class="vg-s ride${doneDep ? ' done' : ''}${cur && !doneDep ? ' cur' : ''}"><span class="vg-st">${display(l.da)}</span><span>${badge(l.line, l.color, l.src)} <b>${esc(l.da.name)}</b>${l.hs ? `<small> direzione ${esc(l.hs)}</small>` : ''}</span></li>`);
    out.push(`<li class="vg-s off${doneArr ? ' done' : ''}${cur && doneDep ? ' cur' : ''}"><span class="vg-st">${display(l.a)}</span><span>Scendi a <b>${esc(l.a.name)}</b><small> · ${l.n} ${l.n === 1 ? 'fermata' : 'fermate'}</small></span></li>`);
    k++;
  }
  out.push(`<li class="vg-s end${ph.kind === 'fine' ? ' done' : ''}"><span class="vg-st">${p.problem?'Da ricalcolare':p.pending?'Da confermare':esc(romeHm(p.arrive))}</span><span>Arrivo · ${esc(toLabel(s))}${p.problem||p.pending?'':` <small>${esc(p.source)}${p.uncertain?' · dati non aggiornati':''}${p.arrive!==s.arriveMs?' · iniziale '+esc(s.arrivi):''}</small>`}</span></li>`);
  return out.join('');
}
// come arrivano gli aggiornamenti con lo schermo spento o l'app chiusa (il browser ferma la pagina: lavora il server)
const pushAvailable = s => s.mode==='push'&&notificationHealth==='ok'&&typeof Notification!=='undefined'&&Notification.permission==='granted'&&Notify.ofJourney(s.viaggio).some(w=>w.mode==='push');
const bgTxt = s => (pushAvailable(s)
  ? 'Con lo schermo spento o l\'app chiusa il telefono ferma l\'app: «esci», «cambio», «scendi», corse soppresse e ritardi arrivano come notifiche dal server. Quando la riapri si aggiorna subito.'
  : 'Senza notifiche, con lo schermo spento o l\'app chiusa non ricevi avvisi: tieni l\'app aperta. Quando la riapri si aggiorna subito.');
const PH_IC = { esci: 'walk', sali: 'clock', cambio: 'swap', bordo: 'next', scendi: 'pin', piedi: 'walk', fine: 'check' };
export function viewHtml(now = Date.now()) {
  const s = J; if (!s) return '';
  const ph=phase(s,now), warning=gpsOn()?gpsWarn(s,gpsHist,now):null,r=rides(s)[ph.idx], gw=warning?.startsWith('Sei ancora a ')?null:warning, question=r&&!r.cancel&&!r.passed&&((r.asked&&now>=expected(r.da))||r.choice==='waiting'||['bordo','scendi'].includes(ph.kind)&&!r.choice);
  const controls = question ? (r.asked ? `<div class="vg-boarding" role="group" aria-label="Conferma salita"><b>Sei salito sulla linea ${esc(r.line)}?</b><div class="vg-acts"><button type="button" class="btn" data-vg-choice="boarded" data-idx="${ph.idx}">Sì, sono a bordo</button><button type="button" class="btn" data-vg-choice="waiting" data-idx="${ph.idx}">Sto ancora aspettando</button><button type="button" class="btn" data-vg-choice="missed" data-idx="${ph.idx}">Ho perso il mezzo</button></div></div>` : `<button type="button" class="btn" data-vg-choice="ask" data-idx="${ph.idx}">${r.choice==='waiting'?'Aggiorna stato salita':'Conferma salita'}</button>`) : '';
  const walking=ph.kind==='piedi'&&!s.walkStarted?`<button type="button" class="btn" data-vg-choice="walking" data-idx="${ph.idx}">Ho iniziato a camminare</button>`:'';
  const alight=r?.choice==='boarded'&&ph.kind==='scendi'?`<div class="vg-acts"><button type="button" class="btn" data-vg-choice="alighted" data-idx="${ph.idx}">Sono sceso</button>${now>=expected(r.a)?`<button type="button" class="btn" data-vg-choice="still" data-idx="${ph.idx}">Sono ancora a bordo</button>`:''}</div>`:'';
  const sig=JSON.stringify([ph.key,ph.title,ph.when,ph.sub,ph.warn,gw,stepsHtml(s,ph,now),controls,alight,walking,s.notif,s.mode,notificationHealth,pushAvailable(s),gpsWanted(),lockWanted(),lockOn()]);
  const lockTxt = !lockSupported() ? 'Questo browser non permette di tenere acceso lo schermo.'
    : lockWanted() ? (lock ? 'Schermo tenuto acceso finché l\'app è davanti.' : 'Il browser per ora non lo concede: riprovo al prossimo tocco.') : 'Lo schermo si spegne come al solito.';
  return `<div class="vg" data-ph="${esc(ph.key)}" data-gw="${esc(gw || '')}" data-sig="${esc(sig)}">`
    + `<p class="vg-route"><span class="vg-od">${icon('route', 'sm')}${esc(fromLabel(s))} ${icon('next', 'sm')} ${esc(toLabel(s))}</span></p>`
    + `<div class="vg-now" data-kind="${ph.kind}" ><span class="vg-ic">${icon(PH_IC[ph.kind] || 'next')}</span><div><div role="status" aria-live="polite"><b class="vg-t">${esc(ph.title)}</b>`
    + `${ph.when ? `<span class="vg-c" data-when="${ph.when}">${esc(inTxt(ph.when, now))}</span>` : ''}<small class="vg-sub">${esc(ph.sub)}</small></div>${controls}${alight}${walking}</div></div>`
    + (ph.warn ? `<p class="vg-warn">${icon('warn', 'sm')}<span>${esc(ph.warn)}</span></p>` : '')
    + (gw ? `<p class="vg-warn vg-gw" role="alert">${icon('locate', 'sm')}<span>${esc(gw)}</span></p>` : '')
    + (gw && gw.includes('se non sei sceso') && !(r?.choice==='boarded'&&ph.kind==='scendi') ? `<div class="vg-acts"><button type="button" class="btn" data-vg-choice="still" data-idx="${checkRide(s,now)?.k}">Sono ancora a bordo</button></div>` : '')
    + `<ol class="vg-steps">${stepsHtml(s, ph, now)}</ol>`
    + `<p class="vg-note">${icon('bell', 'sm')}<span>${esc(s.mode==='push'&&!pushAvailable(s)?'Notifiche in secondo piano non disponibili. Segui le indicazioni nell’app aperta.':s.notif || 'Attivo gli avvisi…')}${pushAvailable(s) && /android/i.test(navigator.userAgent) ? ' Se arrivano in ritardo, togli il browser dalle app in sospensione nelle impostazioni della batteria.' : ''}</span></p>`
    + (gpsSupported() ? `<p class="vg-gps">${icon('locate', 'sm')}<span class="vg-gpst">${esc(gpsLine(s, now))}</span></p>` : '')
    + `<p class="vg-gps">${icon('info', 'sm')}<span>${esc(bgTxt(s))}</span></p>`
    + (gpsSupported() ? `<label class="vg-lock"><input type="checkbox" class="vg-gpscb"${gpsWanted() ? ' checked' : ''}><span><b>Usa la posizione durante il viaggio</b><small>A piedi verso la fermata, nei cambi a piedi, prima di scendere e per pochi minuti dopo salita e discesa (per accorgersi di un mezzo perso o di una discesa mancata); resta sul telefono.</small></span></label>` : '')
    + `<label class="vg-lock"><input type="checkbox" class="vg-lockcb"${lockWanted() ? ' checked' : ''}${lockSupported() ? '' : ' disabled'}><span><b>Schermo sempre acceso</b><small>${esc(lockTxt)} Consuma più batteria; si spegne a fine viaggio.</small></span></label>`
    + `<div class="vg-acts"><button type="button" class="btn vg-recalc">${icon('route', 'sm')}<span>Ricalcola da qui</span></button>`
    + `<button type="button" class="btn vg-end">${icon('close', 'sm')}<span>Termina viaggio</span></button></div></div>`;
}
// aggiornamento leggero (solo conto alla rovescia) se la fase non è cambiata; altrimenti la schermata si ridisegna
export function updateView(root, now = Date.now()) {
  const v = root.querySelector('.vg'); if (!v || !J) return false;
  const ph = phase(J, now); if (v.dataset.ph !== ph.key) return false;
  const tmp=document.createElement('template');tmp.innerHTML=viewHtml(now);
  if(v.dataset.sig!==tmp.content.firstElementChild?.dataset.sig)return false;   // avviso dalla posizione comparso o sparito
  const c = v.querySelector('.vg-c'); if (c && ph.when) c.textContent = inTxt(ph.when, now);
  const g = v.querySelector('.vg-gpst'); if (g) g.textContent = gpsLine(J, now);
  return true;
}
export const shortText = (now = Date.now()) => (J ? phase(J, now).short : '');

// ---- CONDIVIDI COME TESTO (v33.2: ordinato, con il simbolo del mezzo, le linee, gli orari, i cambi e il link alla proposta) ----
const modeIc = l => (l.src === 'nav' ? '⛴️' : /^PM$/i.test(l.line) ? '🚝' : /^T\d$/i.test(l.line) ? '🚊' : '🚌');
const durTxt = m => (m >= 60 ? `${Math.floor(m / 60)} h ${p2(m % 60)}` : `${m} min`);
export function shareText(s, link) {
  const R = rides(s), L = [`🧭 ${fromLabel(s)} → ${toLabel(s)}`,
    `📅 ${longDay(s.date).replace(/^./, c => c.toUpperCase())} · ${s.parti} → ${s.arrivi} (${durTxt(s.minuti)}, ${s.cambi ? `${s.cambi} ${s.cambi > 1 ? 'cambi' : 'cambio'}` : 'senza cambi'}${s.piedi ? `, ${s.piedi} min a piedi` : ''})`, ''];
  let k = 0, walk = 0;
  const flushWalk = (last) => {
    if (!walk) return;
    if (k === 0) L.push(`🚶 ${s.parti}  a piedi ${walk} min`);
    else if (!last) L.push(`🔁 cambio a piedi ${walk} min`);
    walk = 0;
  };
  for (const l of s.legs) {
    if (l.t === 'w') { walk += l.min; continue; }
    if (k > 0 && !walk) L.push('🔁 cambio');
    flushWalk(false);
    L.push(`${modeIc(l)} ${(l.da.hm || romeHm(l.da.ms))}  [${l.line}]${l.hs ? ` direzione ${l.hs}` : ''}`);
    L.push(`      sali a ${l.da.name}`);
    L.push(`   ${(l.a.hm || romeHm(l.a.ms))}  scendi a ${l.a.name} · ${l.n} ${l.n === 1 ? 'fermata' : 'fermate'}`);
    k++;
  }
  if (walk) L.push(`🚶 a piedi ${walk} min fino all'arrivo`);
  L.push(`🏁 ${s.arrivi}  ${toLabel(s)}`, '', `Linee: ${R.map(l => `${modeIc(l)} ${l.line}`).join('  ')}`, 'Orari programmati ACTV: prima di partire controlla il tempo reale.');
  if (link) L.push('', `Apri questa proposta: ${link}`);
  return L.join('\n');
}
// -> 'condiviso' | 'copiato' | 'annullato' | 'errore'
export async function share(s, link) {
  const text = shareText(s, link);
  if (navigator.share) {
    try { await navigator.share({ title: `${fromLabel(s)} → ${toLabel(s)}, ${s.parti}`, text }); return 'condiviso'; }
    catch (e) { if (e?.name === 'AbortError') return 'annullato'; }
  }
  try { await navigator.clipboard.writeText(text); return 'copiato'; } catch { /* sotto */ }
  try {
    const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.appendChild(ta); ta.select(); const ok = document.execCommand('copy'); ta.remove(); return ok ? 'copiato' : 'errore';
  } catch { return 'errore'; }
}

// ---- elenco «I miei viaggi» (schermata iniziale del pianificatore, sopra i percorsi recenti e salvati) ----
export function savedHtml(now = Date.now()) {
  const list = savedList(now); if (!list.length) return '';
  return '<div class="search-category">I miei viaggi</div>' + list.map(s => {
    const go = startable(s, now), r0 = rides(s)[0], day = dayLabel(s.date, now);
    return `<div class="vg-row"><button type="button" class="pp-sug vg-open" data-vg="${esc(s.id)}">${icon('bookmark')}<span><b>${esc(day)} · ${esc(s.parti)}–${esc(s.arrivi)}</b>`
      + `<small>${esc(fromLabel(s))} → ${esc(toLabel(s))} · linea ${esc(r0.line)}${s.cambi ? ` + ${s.cambi} ${s.cambi > 1 ? 'cambi' : 'cambio'}` : ''}</small>${go ? '<small class="vg-ready">si può iniziare ora</small>' : ''}</span></button>`
      + `<button type="button" class="ibtn sm vg-del" data-vgdel="${esc(s.id)}" aria-label="Elimina il viaggio di ${esc(day.toLowerCase())} alle ${esc(s.parti)}" title="Elimina">${icon('trash', 'sm')}</button></div>`;
  }).join('');
}
