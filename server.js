// SERVER WEB. Instrada le richieste, applica la sicurezza (security.js) e serve la pagina; tutta la logica dei mezzi è in live.js.
require('./env');   // impostazioni locali facoltative (.env.local), prima di tutto il resto
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const live = require('./live');
const schedule = require('./schedule');
const gtfs = require('./gtfs');
const tide = require('./tide');
const meteo = require('./meteo');
const avvisi = require('./avvisi');
const watch = require('./watch');
const sec = require('./security');
const { equivalentStops } = require('./stopgroups');
const { audit } = require('./feedaudit');
const percorso = require('./percorso');
const prossime = require('./prossime');
const flusso = require('./flusso');
const area = require('./area');
const fissi = require('./fissi');
const metriche = require('./metriche');
const memoria = require('./memoria');
const mose = require('./mose');
const { D, S, IDS, ready } = live;

const PORT = +process.env.PORT || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '', DIAG_TOKEN = process.env.DIAG_TOKEN || '';
const ALEXA_TOKEN = process.env.ALEXA_TOKEN || '', ALEXA_SKILL_ID = process.env.ALEXA_SKILL_ID || '';   // skill Alexa (alexa/): senza ALEXA_TOKEN l'endpoint è spento
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const fail = (code, msg) => Object.assign(new Error(msg), { code });
const q = (u, k) => u.searchParams.get(k);
// filtri delle API meteo: stazione (lettere, spazi, apostrofo, trattino, max 40) e fonte (elenco chiuso)
function meteoFiltri(u) {
  const st = q(u, 'stazione'), fo = q(u, 'fonte');
  if (st != null && !/^[\p{L}0-9 '’.-]{1,40}$/u.test(st)) throw fail(400, 'stazione non valida');
  if (fo != null && !['cpsm', 'veporto', 'metar'].includes(fo)) throw fail(400, 'fonte non valida: cpsm, veporto o metar');
  return { stazione: st || null, fonte: fo || null };
}

// ---- parametri comuni ----
const wanted = u => { const s = q(u, 'src'); return s ? s.split(',').filter(x => IDS.includes(x)).slice(0, IDS.length) : IDS.slice(); };
const mode = u => (q(u, 'secs') != null ? 'sched' : 'live');   // in modalità orario non c'è stato live
function timeParams(u) {   // { secs, date } già validati; valori invalidi = errore 400
  const secs = sec.vSecs(q(u, 'secs')), date = sec.vDate(q(u, 'date'));
  if (secs === false) throw sec.bad('parametro secs non valido');
  if (date === false) throw sec.bad('parametro date non valido');
  return { secs, date };
}
// GTFS da usare per la data richiesta (modalità "Pianificato"): { G } oppure errore 409 "in caricamento" / nota "nessun GTFS per quella data"
function gtfsFor(i, date, singleDay = false) {
  const r = live.dataFor(i, date, singleDay);
  if (r.loading) throw fail(409, 'Carico gli orari della data scelta, un momento…');
  if (r.busy) throw Object.assign(fail(503, 'Server occupato: riprovo tra pochi secondi'), { retry: 5 });
  if (r.error) throw Object.assign(fail(503, 'Orari della data scelta non disponibili: ' + r.error), { retry: 30 });
  return r;
}
const NO_GTFS = 'Nessun GTFS in archivio copre questa data';
const fullId = (u, key) => { const r = sec.vFullId(q(u, key), IDS); if (!r) throw sec.bad(`parametro ${key} non valido`); return r; };
// Ordine di passaggio: per orario PREVISTO (con ritardo/anticipo reale), poi per orario programmato.
const byExpected = (a, b) => (a.expSec - b.expSec) || (a.schedIn - b.schedIn);
const labelsOf = i => new Map(S[i].vehicles.filter(x => x.tripId && x.label).map(x => [x.tripId, x.label]));
// PIANIFICA PERCORSO (percorso.js): usa gli orari in memoria e, per le partenze di adesso, gli stessi dati in tempo reale dei pannelli.
// La riga del pannello fermata (rows) dà a ogni tratta proposta lo stesso orario e la stessa dicitura che si vedono aprendo la fermata.
const LIVE_U = new URL('http://localhost/');
percorso.init({ G: i => D[i], state: i => S[i]?.state, live: i => S[i]?.live, sourceAt: (i,tid) => Math.max(S[i]?.live?.[tid]?.sourceAt||0,...(S[i]?.vehicles||[]).filter(v=>v.tripId===tid&&!v.old&&!v.sim).map(v=>v.ts||0))||null, serviceActive: schedule.serviceActive,
  rows: (i, sid) => { try { return departuresFor([[i, sid]], LIVE_U).out; } catch { return []; } } });
// linee "src:route_id,…" (solo linee esistenti)
function routesParam(u, key, max) {
  const v = q(u, key); if (!v) return [];
  if (v.length > 400) throw sec.bad(`parametro ${key} non valido`);
  const out = [];
  for (const x of v.split(',').slice(0, max)) {
    const k = x.indexOf(':'), src = x.slice(0, k), r = x.slice(k + 1);
    if (k < 0 || !IDS.includes(src) || !Object.hasOwn(D[src]?.routes || {}, r)) throw sec.bad(`parametro ${key} non valido`);
    out.push(src + ':' + r);
  }
  return out;
}
// parametri comuni del pianificatore: da/a, orario, «arrivo entro», distanza in linea d'aria e filtri
function planParams(u) {
  const da = stopsParam(u, 'da'), a = stopsParam(u, 'a'), t = q(u, 'secs') != null ? timeParams(u) : null, pm = q(u, 'piedi');
  const piediM = pm == null ? null : Number(pm); if (piediM != null && (!Number.isFinite(piediM) || piediM < 0 || piediM > 50000)) throw sec.bad('parametro piedi non valido');
  if (!ready.aut && !ready.nav) throw fail(409, 'Orari in caricamento, riprova tra qualche secondo');
  const entro = q(u, 'arrivo') === '1'; if (entro && !t) throw sec.bad('arrivo entro: manca l\'orario');
  const one = (key, ok) => { const v = q(u, key); if (v == null || v === '') return undefined; if (!ok.includes(v)) throw sec.bad(`parametro ${key} non valido`); return v; };
  // mezzi: nav (battelli) e aut (autobus e tram); bus e tram separati restano accettati per i link e le app non aggiornate
  const mz = q(u, 'mezzi'), mezzi = mz ? new Set(mz.split(',').flatMap(x => (x === 'aut' ? ['bus', 'tram'] : [x]))) : null;
  if (mezzi && (![...mezzi].every(x => ['nav', 'bus', 'tram'].includes(x)) || !mezzi.size)) throw sec.bad('parametro mezzi non valido');
  const cambi = one('cambi', ['0', '1', '2', '3', '4']), pmax = one('piedimax', ['5', '10', '15', '20', '30']);
  const prefs = { mezzi, cambi: cambi == null ? undefined : +cambi, piediMax: pmax == null ? undefined : +pmax, passo: one('passo', ['lento', 'normale', 'veloce']),
    margine: one('margine', ['normale', 'largo']), pref: one('pref', ['equilibrata', 'veloce', 'cambi', 'piedi']), escludi: new Set(routesParam(u, 'escludi', 8)) };
  const piediReale = q(u, 'piedir') === '1' && piediM != null;   // «tutto a piedi» misurato lungo le strade dal telefono
  const rawReady=q(u,'nonPrima'),readyAt=rawReady==null?null:Number(rawReady);
  if(readyAt!=null&&(t||!Number.isSafeInteger(readyAt)||readyAt>Date.now()+6*3600e3||readyAt<0))throw sec.bad('parametro nonPrima non valido');
  return { da, a, secs: t ? t.secs : null, date: t ? t.date : null, piediM, piediReale, entro, prefs, readyAt, ...plannerGtfs(t, entro, mezzi, readyAt) };
}
// orari per il pianificatore in un'altra data: la stessa versione dei GTFS usata dalla modalità «Programmato» (live.dataFor),
// in ordine [aut, nav] come in percorso.js. null = orari in uso adesso.
function plannerGtfs(t, entro, mezzi, readyAt=null) {
  const cal = require('./calendar'), now = cal.romeParts(), date = t?.date || now.ymd;
  const src = ['aut', 'nav'];
  const enabled = i => !mezzi || (i === 'nav' ? mezzi.has('nav') : mezzi.has('bus') || mezzi.has('tram'));
  // Le fermate dei mezzi esclusi restano utili per accessi e cambi a piedi, senza caricarne altri orari.
  const Gs = src.map(i => enabled(i) ? gtfsFor(i, date, true).G || null : D[i]);
  if (!Gs.some((G, n) => enabled(src[n]) && G)) throw fail(404, NO_GTFS);
  const sec = t?.secs ?? now.secs, horizon = percorso.C.HORIZON_S;
  const other = (entro ? sec < 21600 + horizon : sec < 23400) ? cal.addDays(date, -1) :
    !entro && sec + Math.max(0,(readyAt==null?0:readyAt-Date.now())/1000) + horizon >= 86400 ? cal.addDays(date, 1) : null;
  if (!other) return { Gs };
  const adjacent = src.map((i, n) => {
    if (!enabled(i)) return Gs[n];
    const hash = live.hashFor(i, other);
    if (hash && hash === Gs[n]?.meta?.hash && Gs[n].meta.days?.includes(other)) return Gs[n];
    return hash ? gtfsFor(i, other, true).G || null : null;
  });
  return adjacent.some((G, n) => G !== Gs[n]) ? { Gs, feedsByDay: { [other]: adjacent } } : { Gs };
}
// "src:id~metri,src:id~metri~r" (fermate vicine al punto scelto, con la distanza calcolata dal telefono: in linea d'aria, oppure
// con «~r» lungo le strade, sulla rete pedonale scaricata dal CDN: allora il server la usa così com'è)
function stopsParam(u, key) {
  const v = q(u, key); if (!v || v.length > 1400) throw sec.bad(`parametro ${key} non valido`);
  const out = [];
  for (const part of v.split(',').slice(0, 16)) {
    const [id, m, f] = part.split('~'), r = sec.vFullId(id, IDS), mm = m == null ? 0 : Number(m);
    if (!r || !Number.isFinite(mm) || mm < 0 || mm > 5000 || (f != null && f !== 'r')) throw sec.bad(`parametro ${key} non valido`);
    out.push(f === 'r' ? [r[0] + ':' + r[1], Math.round(mm), 1] : [r[0] + ':' + r[1], Math.round(mm)]);
  }
  return out;
}

// Dati del veicolo esposti al pubblico: solo ciò che serve alla mappa (niente stati interni)
const PUBLIC_VEH = ['id', 'src', 'label', 'lat', 'lon', 'bearing', 'speed', 'line', 'color', 'tripId', 'routeId', 'headsign', 'key', 'ts', 'noTs', 'old', 'sim', 'co', 'dup', 'dupWith', 'path', 'reassigned', 'idle'];
const publicVehicle = v => { const o = {}; for (const k of PUBLIC_VEH) if (v[k] !== undefined && v[k] !== null && v[k] !== false) o[k] = v[k]; if (o.speed != null) o.speed = +o.speed.toFixed(1); return o; };

// stato del feed per i servizi scelti (in testa alla risposta dei mezzi e in ogni messaggio del flusso)
function vehMeta(list) {
  const errors = list.map(i => S[i].error).filter(Boolean), now = Date.now();
  return { updated: Math.max(0, ...list.map(i => S[i].updated)), feedTs: Math.max(0, ...list.map(i => S[i].feedTs || 0)) || null,
    error: errors.join('; ') || null, version: live.version(), ready, sim: list.filter(i => S[i].sim),
    stale: list.filter(i => S[i].feedTs && now - S[i].feedTs > 5 * 60e3) };   // servizi il cui feed non si aggiorna da oltre 5 minuti
}
// area servita, in cache per versione dei GTFS
let areaCache = { ver: null, ent: null };
function areaFor() {
  const ver = live.version();
  if (areaCache.ver === ver && areaCache.ent) return areaCache.ent;
  const pts = []; for (const i of IDS) { const G = D[i]; for (const sid in G.stopIndex) { const l = G.stopLoc[sid]; if (l) pts.push([l[0], l[1]]); } }
  const body = Buffer.from(JSON.stringify(area.outline(pts)));
  const ent = { gz: zlib.gzipSync(body), etag: '"a' + crypto.createHash('md5').update(body).digest('hex').slice(0, 16) + '"' };
  areaCache = { ver, ent }; return ent;
}

// marea con cache breve: più utenti = una sola richiesta al portale
let tideCache = { t: 0, v: null };
async function getTideCached(debug) {
  if (!debug && tideCache.v && Date.now() - tideCache.t < 30000) return { ...tideCache.v, mose: mose.brief() };
  const v = await tide.getTide({ debug }); if (!debug) tideCache = { t: Date.now(), v };
  // MOSE in sottofondo SOLO se serve: marea prevista sopra i 90 cm nelle prossime 24 ore (il sollevamento si decide con previsioni
  // oltre 110 cm) o barriere non a riposo all'ultima lettura. Altrimenti la pagina dell'Autorità si legge solo aprendo la marea.
  const hi = Math.max(-999, ...(v?.next || []).filter(n => n.type === 'max' && n.ts < Date.now() + 24 * 3600e3).map(n => n.cm));
  if (hi >= 90 || (mose.brief() && mose.brief().stato !== 'recesso')) mose.refresh().catch(() => {});
  return { ...v, mose: mose.brief() };
}

// Elenco passaggi di una fermata (o di più fermate = zona), con i mezzi equivalenti e senza doppioni
function departuresFor(fulls, u) {
  const { secs, date } = timeParams(u), liveMode = mode(u) === 'live', out = [], seen = new Set(), doneEq = new Set();
  let note = null, liveUpdated = 0;
  for (const [i, sid] of fulls) {
    const r = gtfsFor(i, date);
    if (r.none) { note = NO_GTFS; continue; }
    const G = r.G, own = G === D[i], lab = own ? labelsOf(i) : new Map(), full = `${i}:${sid}`;
    if (!has(G.stopIndex, sid)) continue;                                        // fermata che in quella versione non esiste
    let mine = [];
    for (const eq of equivalentStops(G, sid)) {
      if (doneEq.has(i + ':' + eq)) continue; doneEq.add(i + ':' + eq);           // codici dello stesso palo richiesti più volte (zona o fermata unita): una sola volta
      const isRequest = G.stopIsRequest?.get(eq) || false;
      for (const d of schedule.departures(G, own ? S[i].live : {}, eq, secs, date, liveMode && own ? S[i].state : null)) {
        const k = `${full}|${d.tripId}|${d.seq}|${d.veh ?? ''}|${d.done ? 1 : 0}`;
        if (seen.has(k)) continue; seen.add(k);
        mine.push({ ...d, src: i, stop: full, vehicle: d.vehLabel || lab.get(d.tripId) || null, isRequest });
      }
    }
    for (const d of mine) Object.defineProperty(d, '_G', { value: G, enumerable: false });   // versione del GTFS (fermate successive), non va nella risposta
    out.push(...mine);
    note = live.noteOf(G, date) || note; liveUpdated = Math.max(liveUpdated, S[i].updated);
  }
  return { out: out.sort(byExpected), note, liveUpdated };
}

// corpo JSON delle richieste POST: piccolo, solo application/json, solo dallo stesso sito (niente moduli da altri siti)
function readJson(req, max = 4096) {
  return new Promise((ok, ko) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return ko(sec.bad('formato non valido'));
    const o = req.headers.origin; let oh = null; try { oh = o ? new URL(o).host : null; } catch { oh = ''; }   // «null» o non valida: rifiutata (403, non errore 500)
    if (o && oh !== req.headers.host) return ko(fail(403, 'origine non ammessa'));
    let n = 0; const parts = [];
    req.on('data', c => { n += c.length; if (n > max) { ko(fail(413, 'richiesta troppo grande')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { ok(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch { ko(sec.bad('JSON non valido')); } });
    req.on('error', ko);
  });
}
// parametri di un avviso di arrivo (creazione e ripristino), controllati: corsa e fermata esistenti, preavviso 1-30 min, iscrizione valida
function watchArgs(b, req) {
  const t = sec.vFullId(b?.trip, IDS), st = sec.vFullId(b?.stop, IDS), lead = Math.round(+b?.lead);
  if (!t || !st || t[0] !== st[0] || !(lead >= 1 && lead <= 45)) throw sec.bad('parametri non validi');
  const G = D[t[0]], seq = G.stopTimes.get(t[1]);
  if (!seq || !seq.s.includes(st[1])) throw fail(404, 'corsa o fermata sconosciuta');
  if (b.sub != null && !require('./push').validSub(b.sub)) throw sec.bad('iscrizione alle notifiche non valida');
  let url = `/?trip=${encodeURIComponent(b.trip)}&stop=${encodeURIComponent(b.stop)}`;
  // viaggio guidato (v29): ruolo nel viaggio, identificativo comune (una notifica sola) e minuti a piedi per arrivare alla fermata
  const ruolo = ['esci', 'cambio', 'scendi'].includes(b.ruolo) ? b.ruolo : null, viaggio = ruolo && typeof b.viaggio === 'string' && /^[A-Za-z0-9_-]{6,40}$/.test(b.viaggio) ? b.viaggio : null;
  if (viaggio) url = '/?apri=viaggio';                                // la notifica apre la schermata «In viaggio»
  const walk = ruolo && Number.isInteger(+b.walk) && +b.walk >= 0 && +b.walk <= 60 ? +b.walk : 0;
  return { ruolo, viaggio, walk, sub: b.sub ? { endpoint: b.sub.endpoint, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } } : null, src: t[0], tid: t[1], stop: b.stop,
    style: validStyle(b.style), stopName: typeof b.stopName === 'string' && b.stopName.trim() && b.stopName.length <= 80 ? b.stopName.replace(/[\u0000-\u001f<>]/g, '').trim() : (G.stopBaseNames?.get(st[1]) || G.stops[st[1]] || st[1]), lead, ip: sec.clientIp(req), url };
}
// aspetto della mattonella/cerchio della linea per l'immagine della notifica: solo colori #RRGGBB e due forme
const validStyle = st => {
  const hex = v => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v : null);
  return st && (st.shape === 'tile' || st.shape === 'circle') && hex(st.bg) && hex(st.fg) ? { shape: st.shape, bg: hex(st.bg), fg: hex(st.fg) } : null;
};
const ABOUT_VERSION = 'v34.4';
// elenco delle fermate [id, nome, lat, lon, fonte] (stesso formato di /api/stops; lo usa anche la skill Alexa)
function stopsOut() {
  const out = [];
  for (const i of IDS) {
    const G = D[i];
    for (const s in G.stopIndex) {
      const name = G.stopBaseNames?.get(s) || G.stops[s], l = G.stopLoc[s];
      if (l && name) out.push([`${i}:${s}`, name, l[0], l[1], i]);
    }
  }
  return out;
}
function routesOut() { const out = {}; for (const i of IDS) for (const r in D[i].routes) out[`${i}:${r}`] = { ...D[i].routes[r], src: i }; return out; }
// DATI FISSI sul telefono e dal CDN (fissi.js): file per versione dei GTFS con impronta, indice del ramo «dati» letto da GitHub.
// DATI_REPO: repository del ramo dati (predefinito: quello da cui Render ha preso il codice); DATI_CDN=0 spegne il CDN (tutto dal server).
const DATI_REPO = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(process.env.DATI_REPO || '') ? process.env.DATI_REPO : (process.env.RENDER_GIT_REPO_SLUG || 'nickg1093/TPL-Venezia');
const fissiStore = fissi.store(gtfs.toLL), datiRemote = fissi.remote({ repo: DATI_REPO, enabled: process.env.DATI_CDN !== '0' });
require('./orari').init({ remote: process.env.DATI_CDN === '0' ? null : datiRemote });   // orari di altre date: file per giorno dal CDN (riserva: ZIP)
function fissiManifest() {
  const idx = datiRemote.get(), src = [];
  for (const i of IDS) {
    const c = ready[i] ? fissiStore.get(i, D[i]) : null; if (!c) continue;
    // orari per giorno (CDN, orari.js) per l'uso SENZA RETE sul telefono (public/js/orarioggi.js): oggi e domani, solo se quel giorno
    // usa la stessa versione dei dati fissi (stesse fermate e linee) e il ramo «dati» ha quella versione
    const oggi = require('./calendar').romeYmd(), orariGiorni = idx?.orari?.has(`${i}/${c.v}`)
      ? [oggi, require('./calendar').addDays(oggi, 1)].filter(d => String(live.hashFor(i, d) || '').slice(0, 12) === c.v) : [];
    src.push({ id: i, v: c.v, cdn: !!idx?.fissi.has(`${i}/${c.v}`), ...Object.fromEntries(fissi.NOMI.map(k => [k, c.files[k].sha])), ...(orariGiorni.length ? { orari: orariGiorni } : {}) });
  }
  return { formato: fissi.FORMATO, cdn: datiRemote.bases(), src, pedoni: idx?.pedoni || null };
}
const etagOf = buf => '"' + crypto.createHash('md5').update(buf).digest('hex').slice(0, 20) + '"';
// risposta JSON piccola con ETag (304 a chi l'ha già) e «ricontrolla ogni volta»
function sendTagged(req, res, body, gz, etag, cc = 'no-cache') {
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': cc }); return res.end(); }
  const z = gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': cc, ETag: etag, Vary: 'Accept-Encoding', ...(z ? { 'Content-Encoding': 'gzip' } : {}) });
  res.end(req.method === 'HEAD' ? undefined : z ? gz : (body || zlib.gunzipSync(gz)));
}
let stopsTag = null, routesMemo = null;
// ambiente della skill Alexa: esegue in processo le API in lettura già esposte (stesse regole di budget CPU e memoria del pianificatore)
const ALEXA_API = new Set(['/api/zone', '/api/vehicles', '/api/trip', '/api/avvisi', '/api/tide', '/api/mose', '/api/percorso', '/api/meteo']);
// corse dirette sull'intero GTFS di una data (alexa/diretti.js): la versione dei GTFS è quella della modalità «Programmato» della PWA;
// per oggi e domani basta quella in memoria (stessa impronta). Se la data va caricata, si attende al massimo 4 s, poi «in caricamento» (409).
async function gtfsAlexa(i, ymd) {
  const G0 = D[i], days = G0?.meta?.days;
  if (Array.isArray(days) && days.includes(ymd) && (ymd === require('./calendar').romeYmd() || live.hashFor(i, ymd) === G0.meta.hash)) return G0;
  const fine = Date.now() + 4000;
  for (;;) {
    try { const r = gtfsFor(i, ymd); return r.none ? null : r.G; } catch (e) { if (e.code !== 409 || Date.now() > fine) throw e; await new Promise(ok => setTimeout(ok, 250)); }
  }
}
const alexaMotore = { G: gtfsAlexa, serviceActive: schedule.serviceActive, equivalentStops, live: i => S[i]?.live || null, oggi: () => require('./calendar').romeYmd() };
const alexaAmbiente = {
  diretti: q => require('./alexa/diretti').cerca(alexaMotore, q),
  skillId: ALEXA_SKILL_ID,
  stops: async () => stopsOut(), routes: async () => routesOut(), versione: () => live.version(),
  occupato: () => sec.cpuBusy() || memoria.critico(),
  call: async pathQuery => {
    const u = new URL(pathQuery, 'http://localhost'), api = API.get(u.pathname);
    if (!api || !ALEXA_API.has(u.pathname) || api.raw || api.method || api.auth) throw fail(404, 'non trovato');
    if(u.pathname==='/api/tide')return {...await tide.getTide({maxWaitMs:2000}),mose:mose.brief()};
    if(u.pathname==='/api/mose'){
      const cached=mose.snapshot();const work=mose.refresh();
      if(cached){void work.catch(()=>{});return cached;}
      await require('./bounded-wait').boundedWait(work.catch(()=>{}),2000);
      return mose.snapshot()||{error:'Stato del MOSE non disponibile in questo momento'};
    }
    if (api.cpu) {
      if (sec.cpuBusy() || memoria.critico()) throw Object.assign(fail(503, 'Server occupato, riprova tra pochi secondi'), { busy: true });
      const t0 = performance.now();
      try { return await api.fn(u, {}); } finally { sec.cpuSpent(performance.now() - t0); }
    }
    return api.fn(u, {});
  }
};
const POSTS = new Set(['/api/reload-gtfs', '/api/watch', '/api/watch/cancel', '/api/watch/resub', '/api/watch/restore', '/api/watch/handoff', '/api/errore', '/api/alexa']);

// ---- ROUTE API ----  auth: 'diag' | 'admin' | undefined;  method: 'POST' solo per azioni che modificano lo stato
const API = new Map(Object.entries({
  // risposta CONDIVISA: calcolata una volta per stato del feed e servizi scelti, poi riusata per tutti (ETag: 304 a chi l'ha già)
  '/api/vehicles': { shared: u => wanted(u).map(i => `${i}:${S[i].updated}:${S[i].error ? 1 : 0}`).join('|') + '|' + live.version(), fn: u => {
    const list = wanted(u);
    return { ...vehMeta(list), vehicles: list.flatMap(i => S[i].vehicles.map(publicVehicle)) };
  } },
  // area servita: contorno intorno a tutte le fermate (area.js), uguale per tutti; ricalcolato solo con un GTFS nuovo
  '/api/area': { raw: (u, req, res) => {
    const ent = areaFor();
    if (req.headers['if-none-match'] === ent.etag) { res.writeHead(304, { ETag: ent.etag, 'Cache-Control': 'no-cache' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', 'Cache-Control': 'no-cache', ETag: ent.etag });
    res.end(ent.gz);
  } },
  '/api/scheduled': { fn: u => {
    const errors = [], vehicles = [], coverage = {}, { secs, date } = timeParams(u);
    for (const i of wanted(u)) {
      try {
        const r = gtfsFor(i, date); if (r.none) { coverage[i] = 'missing'; errors.push(`${i === 'nav' ? 'navigazione' : 'automobilistico'}: nessun GTFS in archivio copre questa data`); continue; }
        coverage[i] = r.G?.meta ? (schedule.scheduleMode(r.G, date) === 'approx' ? 'approx' : 'available') : 'unknown';
        for (const v of schedule.positionsNow(r.G, secs, date))
          vehicles.push({ ...v, tripId: v.id, id: `${i}:${v.id}`, src: i, routeId: v.routeId ? `${i}:${v.routeId}` : null });
      } catch (e) { if (e.code === 409 || e.code === 503) throw e; coverage[i] = 'unknown'; errors.push(`${i}: errore`); console.error('scheduled', i, e.message); }
    }
    return { updated: Date.now(), error: errors.join('; ') || null, version: live.version(), ready, vehicles, coverage: { date, per: coverage } };
  } },
  '/api/stops': { raw: (u, req, res) => {
    let gz = live.stopsCache();
    if (!gz) live.setStopsCache(gz = zlib.gzipSync(Buffer.from(JSON.stringify(stopsOut()))));
    if (stopsTag?.gz !== gz) stopsTag = { gz, etag: etagOf(gz) };      // stesso elenco: 304 (prima si riscaricava a ogni apertura)
    sendTagged(req, res, null, gz, stopsTag.etag);
  } },
  // DATI FISSI: indice (impronte dei file per la versione dei GTFS in uso, CDN, rete pedonale) e singoli file (fissi.js)
  '/api/fissi': { raw: (u, req, res) => { const body = Buffer.from(JSON.stringify(fissiManifest())); sendTagged(req, res, body, null, etagOf(body)); } },
  '/api/fisso': { raw: (u, req, res) => {
    const i = q(u, 'src'), f = q(u, 'f'), h = q(u, 'h');
    if (!IDS.includes(i) || !fissi.NOMI.includes(f) || !/^[0-9a-f]{64}$/.test(h || '')) return send(req, res, { error: 'parametri non validi' }, 400);
    const e = ready[i] ? fissiStore.get(i, D[i])?.files[f] : null;
    if (!e || e.sha !== h) return send(req, res, { error: 'versione non più in uso' }, 404);
    sendTagged(req, res, null, e.gz, '"' + h.slice(0, 32) + '"', 'public, max-age=31536000, immutable');   // stessa impronta = stessi byte, per sempre
  } },
  '/api/stop': { cache: true, fn: async u => {
    const [i, sid] = fullId(u, 'id'), G = D[i];
    if (!has(G.stopIndex, sid)) throw fail(404, 'fermata sconosciuta');
    const { out, note, liveUpdated } = departuresFor([[i, sid]], u);
    const departures = out.slice(0, 120), nexts = prossime.attach(departures);
    return { stop: { id: `${i}:${sid}`, name: G.stopBaseNames?.get(sid) || G.stops[sid] || sid, src: i }, liveUpdated, note, departures, nexts };
  } },
  '/api/zone': { cache: true, fn: async u => {
    const list = (q(u, 'ids') || '').split(',').slice(0, 24).map(f => sec.vFullId(f, IDS));
    if (!list.length || list.some(x => !x)) throw sec.bad('parametro ids non valido');
    if (list.some(([i, sid]) => !has(D[i].stopIndex, sid))) throw fail(404, 'zona sconosciuta');
    const { out, note, liveUpdated } = departuresFor(list, u);
    const departures = out.slice(0, 300), nexts = prossime.attach(departures);
    return { liveUpdated, note, departures, nexts };
  } },
  // AVVISI DI ARRIVO (notifiche): chiave pubblica, attivazione, annullamento, messaggi per i dispositivi senza Web Push
  // informazioni sul servizio per la pagina «i»: versione e, se impostato, contatto del titolare (variabile APP_CONTACT; nessun nome)
  '/api/about': { fn: () => ({ version: ABOUT_VERSION, contact: (process.env.APP_CONTACT || '').slice(0, 160) || null }) },
  '/api/push-key': { fn: () => ({ key: watch.publicKey() }) },
  '/api/watch': { method: 'POST', limit: 'watch', fn: async (u, req) => watch.create(watchArgs(await readJson(req), req)) },
  // avvisi attivi sul telefono ripresentati dopo un riavvio del server (al massimo 6 per volta): vedi watch.restore
  '/api/watch/restore': { method: 'POST', limit: 'watch', fn: async (u, req) => {
    const b = await readJson(req, 8192), out = {};
    for (const it of Array.isArray(b.items) ? b.items.slice(0, 8) : []) {
      const id = String(it?.id || '').slice(0, 40);
      try { out[id] = watch.restore({ ...watchArgs(it, req), id: it.id, token: it.token, created: it.created }); }
      catch (e) { out[id] = e.code === 404 ? 'scaduto' : e.code === 429 ? 'limite' : 'non valido'; }
    }
    return { stato: out };
  } },
  '/api/watch/resub': { method: 'POST', limit: 'watch', fn: async (u, req) => {
    const b = await readJson(req), P = require('./push');
    if (typeof b.old !== 'string' || !P.validSub(b.sub)) throw sec.bad('parametri non validi');
    return { updated: watch.resubscribe(b.old, { endpoint: b.sub.endpoint, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } }) };
  } },
  // passaggio degli avvisi dalla vecchia istanza (SIGTERM durante un deploy) a questa: firmato (watch.handoffOk), mai da un browser
  '/api/watch/handoff': { method: 'POST', limit: 'admin', fn: async (u, req) => {
    const raw = await new Promise((ok, ko) => { let n = 0; const parts = []; req.on('data', c => { n += c.length; if (n > 4e6) { ko(fail(413, 'richiesta troppo grande')); req.destroy(); } else parts.push(c); }); req.on('end', () => ok(Buffer.concat(parts).toString('utf8'))); req.on('error', ko); });
    const ts = Number(req.headers['x-tpl-ts']), sig = String(req.headers['x-tpl-sig'] || '');
    if (!watch.handoffOk(ts, raw, sig)) throw fail(403, 'non ammesso');
    let items; try { items = JSON.parse(raw).items; } catch { throw sec.bad('JSON non valido'); }
    if (req.headers['x-tpl-from'] === watch.INSTANCE) return { istanza: watch.INSTANCE, importati: 0, stessa: true };
    return { istanza: watch.INSTANCE, importati: watch.importAll(items), ricevuti: Array.isArray(items) ? items.length : 0 };
  } },
  // errore imprevisto in un telefono (public/js/sistema.js): solo testo tecnico ripulito, contato in memoria (/api/metriche), niente dati dell'utente
  '/api/errore': { method: 'POST', limit: 'watch', fn: async (u, req) => {
    const b = await readJson(req, 1024), t = (x, n) => (typeof x === 'string' ? x.replace(/[^\x20-\x7e\u00c0-\u017f]/g, ' ').replace(/https?:\/\/\S+/g, '').replace(/\d{4,}/g, '#').trim().slice(0, n) : '');
    const k = b.k === 'promessa' ? 'promessa' : 'errore', m = t(b.m, 160), w = t(b.w, 120), v = /^v\d{1,3}(?:\.\d{1,3})?$/.test(b.v || '') ? b.v : '?';   // anche «v33.10» (prima solo una cifra dopo il punto)
    if (m) require('./metriche').errore({ k, m, w, v });
    return { ok: true };
  } },
  '/api/watch/cancel': { method: 'POST', limit: 'watch', fn: async (u, req) => { const b = await readJson(req); return { ok: watch.cancel(String(b.id || ''), String(b.token || '')) }; } },
  // ids=<id>.<token>,… (al massimo 8): un viaggio guidato su un dispositivo senza Web Push legge tutti i suoi avvisi con una richiesta sola
  '/api/watch/poll': { fn: u => {
    const ids = q(u, 'ids');
    if (ids != null) {
      const out = {};
      for (const p of String(ids).split(',').slice(0, 8)) { const [id, token] = p.split('.'); if (id && token) out[id] = watch.poll(id, token); }
      return { r: out };
    }
    const r = watch.poll(q(u, 'id') || '', q(u, 'token') || ''); if (!r) throw fail(404, 'avviso non attivo'); return r;
  } },
  '/api/trip': { fn: async u => {
    const [i, tid] = fullId(u, 'id'), veh = q(u, 'veh');
    if (!sec.vVeh(veh)) throw sec.bad('parametro veh non valido');
    const sched = q(u, 'mode') === 'sched', G = sched ? (gtfsFor(i, timeParams(u).date).G || D[i]) : D[i];
    if (!G.stopTimes.has(tid)) throw fail(404, 'corsa sconosciuta');
    if (sched) return live.tripDetail(i, tid, false, veh || null, G, timeParams(u));
    const r = live.tripDetail(i, tid, true, veh || null, G, null);
    if (q(u, 'lite') !== '1') return r;
    // viaggio guidato: solo stato e fermate (orari attesi), senza il tracciato (che la mappa ha già): ~1/10 dei dati a ogni aggiornamento
    const { shape, others, ...lite } = r; return lite;
  } },
  // pianifica percorso: da/a = fermate candidate (vedi stopsParam); secs/date = partenza scelta (assenti = adesso, in tempo reale)
  '/api/percorso': { cpu: true, fn: u => percorso.plan(planParams(u)) },
  // alternative di una soluzione scelta: stesso percorso ad altri orari, varianti con una linea diversa, altre linee
  '/api/percorso-simili': { cpu: true, fn: u => {
    const p = planParams(u), fam = q(u, 'fam') || '';
    if (!fam || fam.length > 600) throw sec.bad('parametro fam non valido');
    const arr = q(u, 'arr'); if (arr != null && !/^\d{2}:\d{2}$/.test(arr)) throw sec.bad('parametro arr non valido');
    return percorso.simili({ ...p, fam, rotte: routesParam(u, 'rotte', 4), arr });
  } },
  // date selezionabili in modalità Pianificato: solo quelle coperte dai GTFS in archivio
  '/api/dates': { fn: () => live.dateRange() },
  '/api/routes': { raw: (u, req, res) => {
    if (routesMemo?.ver !== live.version()) {
      const body = Buffer.from(JSON.stringify(routesOut())); routesMemo = { ver: live.version(), body, gz: zlib.gzipSync(body), etag: etagOf(body) };
    }
    sendTagged(req, res, routesMemo.body, routesMemo.gz, routesMemo.etag);
  } },
  '/api/shapes': { fn: u => {
    const [i, rid] = fullId(u, 'id');
    return { shapes: has(D[i].routeShapes, rid) ? D[i].routeShapes[rid].map(p => gtfs.toLL(p)) : [] };
  } },
  // MAREA: livello attuale, tendenza e prossimi estremi (CPSM Venezia, open data). Il campione grezzo (?debug=1) richiede DIAG_TOKEN.
  '/api/tide': { fn: u => getTideCached(q(u, 'debug') === '1' && sec.tokenOk(u._req, DIAG_TOKEN)) },
  // AVVISI DI INFOMOBILITÀ (sito ACTV + canale Telegram), con linee e fermate collegate; aggiornati in automatico (avvisi.js)
  '/api/avvisi': { fn: () => avvisi.getAvvisi() },
  // STATO DEL MOSE (barriere alle bocche di porto) dall'Autorità per la Laguna di Venezia, con fonte e ora di lettura (mose.js)
  '/api/mose': { fn: async () => { await mose.refresh(); return mose.snapshot() || { error: 'Stato del MOSE non disponibile in questo momento' }; } },
  // METEO (meteo.js): ultima osservazione di ciascun sensore, dalla cache in memoria (nessuna richiesta esterna durante la risposta, nessuno storico).
  // Centro Maree (vento, pressione, temperatura aria e acqua, umidità), vePORTO (visibilità, se VEPORTO_ENABLED=true), METAR LIPZ (aeroporto).
  // Filtri facoltativi: ?stazione=<parte del nome> e ?fonte=cpsm|veporto|metar. Diagnosi dei cicli di lettura riservata (DIAG_TOKEN).
  '/api/meteo': { fn: u => meteo.snapshot(meteoFiltri(u)) },
  ...Object.fromEntries(['visibilita', 'vento', 'temparia', 'tempacqua', 'umidita', 'pressione', 'metar'].map(c => ['/api/meteo/' + c, { fn: u => {
    const f = meteoFiltri(u), m = meteo.misure({ ...f, categoria: c });
    return { categoria: c, aggiornato: new Date().toISOString(), misure: m[c] };
  } }])),
  '/api/meteo/diagnosi': { auth: 'diag', fn: () => meteo.diagnosi() },
  // SKILL ALEXA «Venezia TPL» (alexa/): la richiesta di Alexa arriva dalla funzione Lambda gratuita di Alexa-hosted (alexa/lambda), con ALEXA_TOKEN.
  // Riusa in processo le API qui sopra (stessi dati, stessi calcoli della PWA); nessun dato personale letto né salvato; spenta senza ALEXA_TOKEN.
  '/api/alexa': { method: 'POST', limit: 'alexa', fn: async (u, req) => {
    if (!ALEXA_TOKEN) throw fail(404, 'non trovato');
    if (!sec.tokenOk(req, ALEXA_TOKEN)) { sec.authFailed(req); throw fail(401, 'Non autorizzato'); }
    const r = await require('./alexa/skill').gestisci(await readJson(req, 65536), alexaAmbiente);
    if (r.status !== 200) throw fail(r.status, 'richiesta non valida');
    return r.body;
  } },
  // FLASH BRIEFING (alexa/flash.js): feed pubblico di sola lettura con le notizie di servizio e la marea; nessun dato personale
  '/api/alexa/flash': { fn: async () => require('./alexa/flash').feed(alexaAmbiente) },
  // DIAGNOSI (riservata, DIAG_TOKEN): analisi dei feed realtime, collegamento col GTFS statico, versioni GTFS in archivio e scelta
  '/api/audit': { auth: 'diag', fn: u => Object.fromEntries(wanted(u).map(i => [i, {
    intervalloLetturaMs: live.REFRESH_MS, periodoPubblicazioneStimatoMs: S[i].pubMs ? Math.round(S[i].pubMs) : null,
    ultimoAggiornamento: S[i].updated ? new Date(S[i].updated).toISOString() : null, posizioniDaOrario: S[i].sim,
    etaFeedSecondi: S[i].feedTs ? Math.round((Date.now() - S[i].feedTs) / 1000) : null,
    collegamentoGtfsStatico: S[i].match,
    veicoli: S[i].raw.vehiclePositions ? audit(S[i].raw.vehiclePositions.buf) : null,
    tripUpdates: S[i].raw.tripUpdates ? audit(S[i].raw.tripUpdates.buf) : null
  }])) },
  '/api/gtfs': { auth: 'diag', fn: () => live.gtfsStatus() },
  // MISURE AGGREGATE (riservate, DIAG_TOKEN): richieste e byte per endpoint, durate, codici, flusso, CPU e memoria; si azzerano al riavvio (metriche.js)
  '/api/metriche': { auth: 'diag', fn: () => metriche.snapshot() },
  // PER GIORNO (riservato, DIAG_TOKEN): persone diverse stimate e operazioni (richieste per endpoint) di oggi e degli ultimi 60 giorni, solo numeri
  '/api/metriche/giorni': { auth: 'diag', fn: () => metriche.giorni() },
  // MODELLO DEGLI EVENTI DEGLI AVVISI (riservato, DIAG_TOKEN): archivio delle comunicazioni, eventi passati, in corso e futuri con cronologia
  '/api/avvisi-eventi': { auth: 'diag', fn: () => avvisi.eventiDiag() },
  // quale IP vede il server per chi chiama (serve a scegliere TRUST_PROXY): intestazione X-Forwarded-For grezza e IP usato per i limiti
  '/api/whoami': { auth: 'diag', fn: (u, req) => ({ xForwardedFor: req.headers['x-forwarded-for'] || null, remote: req.socket.remoteAddress, ipUsato: sec.clientIp(req), trustProxy: process.env.TRUST_PROXY ?? null }) },
  // RICARICA GTFS (riservata, ADMIN_TOKEN, solo POST): controlla il sito ACTV, archivia le versioni nuove e rivaluta quale usare
  '/api/reload-gtfs': { auth: 'admin', method: 'POST', fn: async () => {
    const res = {};
    for (const i of IDS) res[i] = await live.syncStatic(i).catch(e => ({ error: e.message }));
    return { ok: true, risultato: res };
  } }
}));

const respCache = new Map(), sharedCache = new Map();
memoria.quando(() => { respCache.clear(); sharedCache.clear(); });   // memoria alta: via le risposte in cache (si ricalcolano)
// ---- risposte ----
function send(req, res, obj, code = 200, extra = {}) {
  const body = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj));
  const head = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding', ...extra };
  if (body.length < 1024 || !/\bgzip\b/.test(req.headers['accept-encoding'] || '')) { res.writeHead(code, head); return res.end(body); }
  zlib.gzip(body, (err, z) => { res.writeHead(code, err ? head : { ...head, 'Content-Encoding': 'gzip' }); res.end(err ? body : z); });
}
const text = (res, code, msg, extra = {}) => { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra }); res.end(msg); };

// ---- FILE STATICI: pagina e risorse (public/) + Leaflet (da node_modules, servito dallo stesso sito: nessuna dipendenza da CDN) ----
// Letti UNA volta all'avvio e tenuti in memoria già compressi: nessun accesso al disco per richiesta, quindi nessuna possibilità di
// percorsi tipo ../ (si cerca solo per chiave esatta nella tabella).
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const statics = new Map();
function loadStatics(dir, base = '') {
  if (!fs.existsSync(dir)) return false;
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, f.name), url = base + '/' + f.name;
    if (f.isDirectory()) { loadStatics(full, url); continue; }
    const ext = path.extname(f.name).toLowerCase(); if (!MIME[ext]) continue;           // solo tipi noti
    const body = fs.readFileSync(full), compressible = /^\.(html|js|css|webmanifest|json|svg|txt)$/.test(ext);
    const head = { 'Content-Type': MIME[ext], 'Cache-Control': ext === '.png' || url.startsWith('/vendor/') ? 'public, max-age=604800' : url === '/icons/sprite.svg' ? 'public, max-age=3600' : 'no-cache',   // simboli: richiesti a ogni disegno, senza questa riga il browser li ricontrolla ogni volta
      ETag: '"' + crypto.createHash('md5').update(body).digest('hex').slice(0, 20) + '"' };
    if (f.name === 'sw.js') head['Service-Worker-Allowed'] = '/';
    statics.set(url, { head, body, gz: compressible ? zlib.gzipSync(body) : null });
  }
  return true;
}
loadStatics(path.join(__dirname, 'public'));
// PAGINE LEGALI PUBBLICHE: /privacy e /terms (public/privacy.html, terms.html). Titolare e contatto si inseriscono all'avvio dalle variabili
// APP_OWNER (nome o denominazione del titolare) e APP_CONTACT (e-mail o indirizzo, già usato nella pagina «i»); testo sempre HTML-escapato.
// Senza APP_OWNER/APP_CONTACT le pagine lo dicono apertamente invece di inventare un nome.
function pagineLegali() {
  const esc = v => String(v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const owner = (process.env.APP_OWNER || '').trim().slice(0, 160), contact = (process.env.APP_CONTACT || '').trim().slice(0, 160);
  const titolare = owner ? `Titolare del trattamento e gestore del servizio: <b>${esc(owner)}</b>, sviluppatore indipendente del progetto «Venezia TPL live».`
    : 'Titolare del trattamento e gestore del servizio: lo sviluppatore indipendente del progetto «Venezia TPL live» (profilo Instagram <b>@olocin_g</b>).';
  const contatto = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(contact) ? `<a href="mailto:${esc(contact)}">${esc(contact)}</a>` : contact ? esc(contact) : 'indirizzo indicato nella scheda «Informazioni» dell\'app';
  for (const [url, file] of [['/privacy', '/privacy.html'], ['/terms', '/terms.html']]) {
    const ent = statics.get(file); if (!ent) continue;
    const body = Buffer.from(ent.body.toString('utf8').replace(/\{\{TITOLARE\}\}/g, titolare).replace(/\{\{CONTATTO\}\}/g, contatto));
    const novo = { head: { ...ent.head, 'Cache-Control': 'no-cache', ETag: '"' + crypto.createHash('md5').update(body).digest('hex').slice(0, 20) + '"' }, body, gz: zlib.gzipSync(body) };
    statics.set(url, novo); statics.set(url + '/', novo); statics.delete(file);      // un solo indirizzo per pagina, senza duplicati
  }
}
pagineLegali();
try { loadStatics(path.join(path.dirname(require.resolve('leaflet/package.json')), 'dist'), '/vendor/leaflet'); }
catch { console.error('Leaflet non trovato: esegui "npm install" (la mappa non si vedrà)'); }
// dalla cartella dist di Leaflet servono solo libreria, stili e immagini dei controlli
for (const k of [...statics.keys()]) if (k.startsWith('/vendor/leaflet/') && !/^\/vendor\/leaflet\/(leaflet\.(js|css)|images\/.+)$/.test(k)) statics.delete(k);

function serveStatic(req, res, ent) {
  if (req.headers['if-none-match'] === ent.head.ETag) { res.writeHead(304, { ETag: ent.head.ETag, 'Cache-Control': ent.head['Cache-Control'] }); return res.end(); }
  const gz = ent.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  res.writeHead(200, gz ? { ...ent.head, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : ent.head);
  res.end(req.method === 'HEAD' ? undefined : (gz ? ent.gz : ent.body));
}

// ---- AGGIORNAMENTO A SPINTA (Server-Sent Events) ----
// "1" = dati nuovi dal feed (ricaricare mezzi e pannelli); "0" = solo tempo trascorso (ricaricare i pannelli aperti).
// Due tipi di collegamento: quello «di vecchio tipo» (app non ancora aggiornata: solo "1"/"0") e il flusso con le differenze dei mezzi
// (flusso.js: elenco completo all'apertura, poi solo i cambiamenti, compresso). Le differenze si calcolano una volta per lettura del feed.
const sse = new Set(), flussi = new Set();
const differ = Object.fromEntries(IDS.map(i => [i, flusso.makeDiffer()]));
live.events.on('push', changed => {
  const m = `data: ${changed ? 1 : 0}\n\n`; for (const r of sse) { try { r.write(m); } catch { sse.delete(r); } }
  const delta = {}; for (const i of IDS) delta[i] = differ[i].diff(S[i].vehicles.map(publicVehicle));
  const byKey = new Map();                                               // stesso messaggio per chi ha scelto gli stessi servizi
  for (const f of flussi) {
    let msg = byKey.get(f.key);
    if (msg === undefined) {
      const set = flusso.strip(f.src.flatMap(i => delta[i].set), f.np), del = f.src.flatMap(i => delta[i].del), meta = vehMeta(f.src);
      msg = flusso.event(set.length || del.length ? { t: 'd', ...(set.length ? { s: set } : {}), ...(del.length ? { d: del } : {}), m: meta } : { t: 'm', m: meta });
      byKey.set(f.key, msg);
    }
    if (!f.conn.send(msg)) flussi.delete(f);
  }
});
setInterval(() => {                                                       // evita che i proxy chiudano la connessione
  for (const r of sse) { try { r.write(': ping\n\n'); } catch { sse.delete(r); } }
  for (const f of flussi) if (!f.conn.send(': ping\n\n')) flussi.delete(f);
}, 20000).unref();

// ---- GESTORE RICHIESTE ----
async function onRequest(req, res) {
  let u;
  const mt = metriche.begin(res, sec.clientIp(req));
  if ((req.url || '').length > 2048) return text(res, 414, 'Indirizzo troppo lungo');
  try { u = new URL(req.url, 'http://localhost'); } catch { return text(res, 400, 'Richiesta non valida'); }
  sec.securityHeaders(req, res);
  const p = u.pathname;
  if (sec.httpsRedirect(req, res, p)) return;
  if (p === '/healthz') { mt.name('/healthz'); return text(res, 200, 'ok'); }
  mt.name(API.has(p) || p === '/api/stream' ? p : p.startsWith('/api/') ? 'altro' : statics.has(p === '/' ? '/index.html' : p) ? (p === '/' || p === '/index.html' ? 'pagina' : 'file') : p.includes('.') ? 'altro' : 'pagina');
  if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && POSTS.has(p))) return text(res, 405, 'Metodo non consentito', { Allow: 'GET, HEAD' });
  if (p === '/robots.txt') return text(res, 200, 'User-agent: *\nDisallow: /api/\nDisallow: /healthz\n', { 'Cache-Control': 'public, max-age=3600' });

  // Blocco progressivo di chi sfora di continuo: SOLO sulle richieste costose (pianificatore, fermate, corse, orari, endpoint riservati).
  // Avvisi di arrivo, flusso dei mezzi, file dell'app e dati leggeri restano sempre serviti: molti utenti possono condividere lo stesso IP
  // (rete mobile, wifi pubblico) e uno script sulla stessa rete non deve far perdere a nessuno le notifiche o la mappa.
  const cls = sec.classOf(p), costly = cls === 'plan' || cls === 'heavy' || !!API.get(p)?.auth;
  const blk = costly ? sec.blocked(req) : 0;
  if (blk) { metriche.count('bloccati'); return text(res, 429, 'Troppe richieste', { 'Retry-After': String(blk) }); }
  const wait = sec.limit(req, cls);
  if (wait) return text(res, 429, 'Troppe richieste', { 'Retry-After': String(wait) });

  if (p === '/api/stream') {
    const release0 = sec.sseAcquire(req);
    if (!release0) { metriche._M.sse.rifiutati++; return text(res, 429, 'Troppe connessioni', { 'Retry-After': '30' }); }
    const ip = sec.clientIp(req); metriche.sseOpen(ip);
    const release = () => { release0(); metriche.sseClose(ip); };
    const head = { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' };
    if (q(u, 'd') !== '1') {                                               // vecchio tipo
      res.writeHead(200, head); res.write('retry: 2000\n\n'); sse.add(res);
      req.on('close', () => { sse.delete(res); release(); });
      return;
    }
    const gzip = q(u, 'z') !== '0' && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    res.writeHead(200, gzip ? { ...head, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' } : head);
    // p=0: senza il tratto di linea dei mezzi (v.path): a zoom basso non si vede (meno di 3 px) e vale circa un terzo dei byte del flusso
    const src = wanted(u), np = q(u, 'p') === '0', f = { conn: flusso.connection(res, { gzip }), src, np, key: src.join(',') + (np ? '|p0' : '') };
    f.conn.send('retry: 3000\n\n');
    f.conn.send(flusso.event({ t: 'f', v: src.flatMap(i => differ[i].all()).map(v => (np ? flusso.noPath(v) : v)), m: vehMeta(src) }));
    flussi.add(f);
    req.on('close', () => { flussi.delete(f); f.conn.close(); release(); });
    return;
  }

  const leave = p.startsWith('/api/watch') ? () => {} : sec.enter(req);   // richieste contemporanee dallo stesso IP (avvisi di arrivo esclusi)
  if (!leave) return text(res, 429, 'Troppe richieste contemporanee', { 'Retry-After': '2' });
  res.once('close', leave);
  const api = API.get(p);
  if (api) {
    if ((api.method || 'GET') !== req.method && !(req.method === 'HEAD' && !api.method)) return text(res, 405, 'Metodo non consentito', { Allow: api.method || 'GET, HEAD' });
    if (api.limit) { const w = sec.limit(req, api.limit); if (w) return text(res, 429, 'Troppe richieste', { 'Retry-After': String(w) }); }
    if (api.auth) {
      if (sec.limit(req, 'admin')) return text(res, 429, 'Troppi tentativi', { 'Retry-After': '60' });
      if (!sec.tokenOk(req, api.auth === 'admin' ? ADMIN_TOKEN : DIAG_TOKEN)) { sec.authFailed(req); return text(res, 401, 'Non autorizzato', { 'WWW-Authenticate': 'Bearer' }); }
    }
    try {
      u._req = req;
      if (api.raw) return api.raw(u, req, res);
      if (api.cpu) {                                                       // pianificatore: budget di CPU globale (security.js)
        if (sec.cpuBusy() || memoria.critico()) { metriche.count('rinviati'); return send(req, res, { error: 'Server occupato, riprovo tra pochi secondi', busy: true }, 503, { 'Retry-After': '3' }); }
        const t0 = performance.now();
        try { return send(req, res, await api.fn(u, req)); } finally { sec.cpuSpent(performance.now() - t0); }
      }
      // risposte di /api/stop e /api/zone: stessa richiesta (stessa fermata/zona, stessa ora) nello stesso secondo e mezzo = un solo calcolo, anche con molti utenti
      if (api.shared) {
        const ck = p + '?' + (q(u, 'src') || ''), k = api.shared(u), hit = sharedCache.get(ck);
        let ent = hit && hit.k === k ? hit : null;
        if (!ent) { const body = Buffer.from(JSON.stringify(await api.fn(u, req))); ent = { k, body, gz: zlib.gzipSync(body, { level: 6 }), etag: '"' + crypto.createHash('md5').update(body).digest('hex').slice(0, 16) + '"' }; if (sharedCache.size > 20) sharedCache.clear(); sharedCache.set(ck, ent); }
        if (req.headers['if-none-match'] === ent.etag) { res.writeHead(304, { ETag: ent.etag, 'Cache-Control': 'no-cache' }); return res.end(); }
        const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache', ETag: ent.etag, Vary: 'Accept-Encoding', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
        return res.end(req.method === 'HEAD' ? undefined : gz ? ent.gz : ent.body);
      }
      if (api.cache) { const k = req.url, hit = respCache.get(k), now = Date.now(); if (hit && now - hit.t < 1500) return send(req, res, await hit.p); const p = Promise.resolve().then(() => api.fn(u, req)); respCache.set(k, { t: now, p }); p.catch(() => respCache.delete(k)); if (respCache.size > 200) for (const [kk, v] of respCache) if (now - v.t >= 1500) respCache.delete(kk); return send(req, res, await p); }
      send(req, res, await api.fn(u, req));
    } catch (e) {
      if (e.code === 503) return send(req, res, { error: e.message, busy: true }, 503, { 'Retry-After': String(e.retry || 5) });   // momentaneo: l'app riprova
      const code = e.code >= 400 && e.code < 500 ? e.code : 500;
      if (code === 500) console.error(`errore ${p}:`, e.stack || e.message);
      send(req, res, { error: code === 500 ? 'errore interno' : e.message }, code);       // dettagli interni mai al client
    }
    return;
  }
  if (p.startsWith('/api/')) return send(req, res, { error: 'non trovato' }, 404);

  const ent = statics.get(p === '/' ? '/index.html' : p);
  if (ent) return serveStatic(req, res, ent);
  if (p.includes('.') || p.startsWith('/vendor/')) return text(res, 404, 'Non trovato');   // file inesistente: 404 vero
  const page = statics.get('/index.html');
  return page ? serveStatic(req, res, page) : text(res, 500, 'public/index.html mancante');
}

// AVVIO DEL SERVER WEB. Funziona uguale su un hosting (Render) e su un computer di casa:
//  · HOST: indirizzo di ascolto (predefinito 0.0.0.0 = raggiungibile dagli altri dispositivi della stessa rete; 127.0.0.1 = solo questo computer);
//  · TLS_CERT + TLS_KEY (file PEM, es. creati con mkcert): HTTPS diretto, necessario sui telefoni per posizione, notifiche e installazione
//    quando si apre l'app con l'indirizzo del computer (su "localhost" il browser lo consente anche senza HTTPS).
const HOST = process.env.HOST || '0.0.0.0';
const handler = (req, res) => { onRequest(req, res).catch(e => { console.error('richiesta:', e.stack || e.message); if (!res.headersSent) text(res, 500, 'Errore interno'); else res.end(); }); };
let server, scheme = 'http';
if (process.env.TLS_CERT && process.env.TLS_KEY) {
  try { server = require('https').createServer({ cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) }, handler); scheme = 'https'; }
  catch (e) { console.error('HTTPS non attivato (certificato o chiave non leggibili):', e.message); }
}
server ||= http.createServer(handler);
server.headersTimeout = 15000; server.requestTimeout = 30000; server.keepAliveTimeout = 5000; server.maxHeadersCount = 60;   // protezione da connessioni lente (slowloris)
server.on('error', e => { console.error(e.code === 'EADDRINUSE' ? `La porta ${PORT} è già in uso: chiudi l'altra copia dell'app o imposta PORT con un altro numero.` : 'server: ' + e.message); process.exit(1); });
server.listen(PORT, HOST, () => {
  console.log(`App avviata: ${scheme}://localhost:${PORT}`);
  if ((HOST === '0.0.0.0' || HOST === '::') && !process.env.RENDER) {        // indirizzi di rete utili solo in locale (su Render sono interni)
    const addrs = Object.values(require('os').networkInterfaces()).flat().filter(a => a && a.family === 'IPv4' && !a.internal).map(a => `${scheme}://${a.address}:${PORT}`);
    if (addrs.length) console.log('Dagli altri dispositivi della stessa rete: ' + addrs.join('  '));
  }
});

// ---- AVVIO ----
live.startLoops();
live.startStatic();
datiRemote.start();
// avvisi: linee e fermate si riconoscono con i GTFS in uso (indici ricostruiti solo quando cambia la versione dei dati)
let avCtx = { v: -1 };
avvisi.setContext(() => {
  if (avCtx.v === live.version()) return avCtx;
  const known = new Map(), byName = new Map(), lineStops = new Map(), names = new Map();
  const add = (k, id) => { if (k) (byName.get(k) || byName.set(k, []).get(k)).push(id); };
  for (const i of IDS) {
    const G = D[i]; if (!G?.routes) continue;
    for (const r of Object.values(G.routes)) if (r?.name) { const k = String(r.name).toUpperCase(), l = known.get(k) || known.set(k, []).get(k); if (!l.some(x => x.s === i)) l.push({ n: r.name, s: i, c: r.color || null }); }
    const nm = s => G.stopBaseNames?.get(s) || G.stops[s] || '';
    for (const s in G.stopIndex || {}) {
      const id = `${i}:${s}`, full = nm(s), bare = full.replace(/\s*[“"'‘’”]\s*[A-Za-z0-9]{1,2}\s*[“"'‘’”]\s*$/, '');   // "Riva de Biasio "A"" risponde anche a "Riva de Biasio"
      names.set(id, full); const k1 = avvisi.norm(full), k2 = avvisi.norm(bare); add(k1, id); if (k2 && k2 !== k1) add(k2, id);
    }
    // quali fermate (id) serve ciascuna linea: serve a capire se "linea 13" è un battello o un bus e quali fermate dell'avviso la riguardano davvero
    const byRoute = new Map(), seen = new Set();
    for (const tid of G.tripIds || []) {
      const tr = G.trips[tid], st = G.stopTimes.get(tid); if (!tr || !st) continue;
      const key = `${tr.route}|${tr.shape}|${st.s.length}`; if (seen.has(key)) continue; seen.add(key);
      const set = byRoute.get(tr.route) || byRoute.set(tr.route, new Set()).get(tr.route);
      for (const sid of st.s) set.add(`${i}:${sid}`);
    }
    for (const [rid, set] of byRoute) {
      const r = G.routes[rid]; if (!r?.name) continue;
      const k = `${i}:${String(r.name).toUpperCase()}`, out = lineStops.get(k) || lineStops.set(k, new Set()).get(k);
      for (const id of set) out.add(id);
    }
  }
  return (avCtx = { v: live.version(), known, byName, lineStops, nameOf: id => names.get(id) || id });
});
avvisi.setTideSource(() => tide.snapshot());
// prossima corsa della stessa linea dalla stessa fermata (per l'avviso di corsa soppressa): orario "HH:MM" o null
function nextSameLine(i, tid, stopFull) {
  const G = D[i], trip = G.trips[tid], st = G.stopTimes.get(tid), sid = stopFull.split(':').slice(1).join(':'); if (!trip || !st) return null;
  const k = st.s.indexOf(sid); if (k < 0) return null;
  const t0 = st.d[k]; let best = null;
  for (const t2 of G.tripIds) {
    const tr = G.trips[t2]; if (t2 === tid || tr.route !== trip.route) continue;
    const s2 = G.stopTimes.get(t2), j = s2.s.indexOf(sid); if (j < 0 || j === s2.s.length - 1) continue;
    const t = s2.d[j]; if (t <= t0 || (best != null && t >= best) || !schedule.isActiveToday(G, t2)) continue;
    best = t;
  }
  return best == null ? null : schedule.hhmm(best);
}
watch.init({ tripDetail: (i, tid) => live.tripDetail(i, tid, true), next: nextSameLine });   // mittente delle notifiche: push.subjectFrom (variabili d'ambiente)
avvisi.start();
if (process.env.METEO !== '0') meteo.start();   // letture meteo continue e indipendenti per fonte (METEO=0 le spegne, es. nelle prove)
tide.start({ archivio: process.env.MAREA_ARCHIVIO === '0' ? null : { repo: DATI_REPO } });   // raccolta periodica del livello di marea; storia recuperata dall'archivio GitHub dopo un riavvio

// KEEP-ALIVE Render (piano gratuito): si addormenta dopo 15 min senza richieste in ingresso.
// Il server si auto-contatta dall'esterno (URL pubblico) ogni 10 min finché è sveglio; per svegliarlo da spento serve un pinger esterno su /healthz (vedi README).
const SELF = process.env.RENDER_EXTERNAL_URL || process.env.KEEPALIVE_URL;
if (SELF && /^https?:\/\//.test(SELF)) setInterval(() => fetch(SELF.replace(/\/$/, '') + '/healthz', { signal: AbortSignal.timeout(15000) }).catch(() => {}), 10 * 60 * 1000).unref();

// ---- ROBUSTEZZA ----
process.on('unhandledRejection', e => console.error('promessa non gestita:', e && e.stack || e));
// errore non gestito: riavvio (lo fa Render). Prima, al massimo 3 s per dire ai dispositivi con avvisi attivi di riaprire l'app (dopo il riavvio
// la memoria è vuota e gli avvisi tornano quando il telefono li ripresenta)
let crash = false;
process.on('uncaughtException', e => {
  console.error('errore non gestito, riavvio:', e && e.stack || e);
  if (crash) process.exit(1); crash = true;
  setTimeout(() => process.exit(1), 3500).unref();
  Promise.resolve().then(() => watch.pauseAll(3000)).catch(() => {}).finally(() => process.exit(1));
});
// avvisi attivi alla nuova istanza (vedi watch.js); se non è possibile, un messaggio «avvisi in pausa» ai dispositivi
async function passaAvvisi() {
  const items = watch.exportAll(); if (!items.length) return;
  let ok = false;
  if (SELF && /^https?:\/\//.test(SELF) && process.env.VAPID_PRIVATE_KEY) {
    try {
      const body = JSON.stringify({ items }), ts = Date.now();
      const r = await fetch(SELF.replace(/\/$/, '') + '/api/watch/handoff', { method: 'POST', body, signal: AbortSignal.timeout(10000),
        headers: { 'Content-Type': 'application/json', 'X-Tpl-Ts': String(ts), 'X-Tpl-Sig': watch.handoffSig(ts, body), 'X-Tpl-From': watch.INSTANCE } });
      const d = r.ok ? await r.json() : null;
      ok = !!d && !d.stessa && d.istanza !== watch.INSTANCE && d.ricevuti === items.length;
      console.log(`avvisi: passaggio alla nuova istanza ${ok ? 'riuscito' : 'non riuscito'} (${items.length} attivi, ${d?.importati ?? 0} nuovi là)`);
    } catch (e) { console.log('avvisi: passaggio non riuscito:', e.message); }
  }
  if (!ok) console.log(`avvisi: messaggio «in pausa» a ${await watch.pauseAll()} dispositivi`);
}
let chiusura = false;
async function shutdown(sig) {
  if (chiusura) return; chiusura = true;
  console.log(sig + ': chiusura ordinata');
  setTimeout(() => process.exit(0), 25000).unref();                    // Render aspetta 30 s prima di SIGKILL
  try { await passaAvvisi(); } catch { /* si chiude comunque */ }
  for (const r of sse) { try { r.end(); } catch { /* già chiusa */ } }
  for (const f of flussi) f.conn.close();
  server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM')); process.on('SIGINT', () => shutdown('SIGINT'));
