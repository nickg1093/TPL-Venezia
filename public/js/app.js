// APP PRINCIPALE: mappa, mezzi in movimento, ricerca, pannelli (fermata · zona · corsa) con navigazione e inseguimento.
// Moduli: util.js (testo, icone, nomi, colori, etichette) · zones.js (zone di fermate) · tide.js (marea) · pwa.js (installazione).
import * as Sistema from './sistema.js';   // per primo: i controlli sugli errori imprevisti valgono anche durante l'avvio
import { hm, $, esc, p2, nowSecs, fmtSecs, localDate, icon, srcIcon, vehIcon, vehName, lum, colorInfo, badge, ptHtml, etaText, tickEta, delayInfo, api, onBusy, ritenta, riuscito, NON_ORA, etaPosizione, romeP } from './util.js';
import { zones, zoneOf, snorm, buildZones, norm, unitOf, mergeDuplicates, groups, aliasOf } from './zones.js';
import * as Tide from './tide.js';
import * as Livelli from './livelli.js';
import * as Scegli from './scegli.js';
import * as Avvisi from './avvisi.js';
import * as Pwa from './pwa.js';
import * as Schermo from './schermo.js';
import { createLocator } from './locate.js';
import * as Fav from './fav.js';
import * as Notify from './notify.js';
import * as Info from './info.js';
import * as Plan from './percorso.js';
import * as Viaggio from './viaggio.js';
import * as Scorri from './scorri.js';
import * as Guida from './guida.js';
import * as Nav from './nav.js';
import * as Favs from './favs.js';
import * as Fissi from './fissi.js';
import * as OrariOggi from './orarioggi.js';

const POLL_MS = 2000, MIN_STOP_ZOOM = 14;
onBusy(b => { $('busybar').hidden = !b; document.body.classList.toggle('busy', b); });   // barra di caricamento per le richieste lente

// Avviso breve in basso sulla mappa (si chiude da solo o con un tocco)
let toastTimer = null;
function toast(text, ms = 6000) {
  const el = $('toast'); if (!el) return;
  el.textContent = text; el.hidden = false; clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}
$('toast').onclick = () => { $('toast').hidden = true; };

// ---------------------------------------------------------------------------------------------------------------------
// ELEMENTI E STATO
// ---------------------------------------------------------------------------------------------------------------------
const statusEl = $('status'), filterEl = $('filter'), resultsEl = $('search-results'), panel = $('panel'), plist = $('plist'), chipsArea = $('chips-area');
const pname = $('pname'), psub = $('psub'), pstatus = $('pstatus'), pbadge = $('pbadge'), pback = $('pback'), pfollow = $('pfollow'), pfav = $('pfav'), pnotify = $('pnotify'), pplan = $('pplan'), pshare = $('pshare');
const range = $('tl-range'), dateEl = $('tl-date');
const searchContainer = $('search-container'), searchToggleBtn = $('search-toggle-btn');

let mode = 'live', staticVer = -1, lastUpdate = Date.now(), lastLoadSecs = -1, isPlaying = false, playTimer = null;
const active = new Set(['nav', 'aut']);
let routesData = {}, stops = [], vehicles = [];
const stopById = new Map();   // id principale -> voce dell'elenco fermate (senza doppioni)
let lineFilter = null;   // {src, name, ids}: scelta dalla ricerca, mostra solo i mezzi (e il percorso) di quella linea
let selVeh = null, follow = false, routeToken = 0, vehMemo = { trip: null, y: 0 };

// Pannello aperto: current = { t:'stop'|'zone'|'trip', ... }; navStack = i pannelli da cui si è arrivati (per il link "indietro")
let current = null, lastDeps = null, lastTrip = null, panelTimer = null;
const navStack = [];

dateEl.value = localDate();
// campo del giorno (modalità Programmato): selettore dell'app (scegli.js), il campo nascosto tiene il valore come prima
const dateBtn = $('tl-date-btn');
let dateNoteKey = '';
function dateNote(state, per = null) {
  const el = $('tl-date-note'); if (!el) return;
  if (mode !== 'sched' || dateEl.value <= localDate()) {
    dateNoteKey = ''; el.hidden = true; el.textContent = ''; dateBtn.removeAttribute('aria-describedby'); return;
  }
  const key = dateEl.value + '|' + [...active].sort().join(',');
  if (state === 'loading' && key === dateNoteKey) return;
  dateNoteKey = key;
  let msg = 'Verifica degli orari…';
  if (state === 'error') msg = 'Orari non verificabili al momento.';
  if (state === 'result') {
    const labels = { nav: 'navigazione', aut: 'autobus e tram' };
    const ids = [...active], ok = ids.filter(i => per?.[i] === 'available');
    const missing = ids.filter(i => per?.[i] === 'missing'), approx = ids.filter(i => per?.[i] === 'approx');
    const unknown = ids.filter(i => !ok.includes(i) && !missing.includes(i) && !approx.includes(i));
    msg = ok.length === ids.length ? 'Orari disponibili per la data scelta.' : [
      ok.length ? 'Orari disponibili: ' + ok.map(i => labels[i]).join(', ') : '',
      missing.length ? 'Orari non disponibili: ' + missing.map(i => labels[i]).join(', ') : '',
      approx.length ? 'Orari indicativi: ' + approx.map(i => labels[i]).join(', ') : '',
      unknown.length ? 'Orari non verificabili: ' + unknown.map(i => labels[i]).join(', ') : ''
    ].filter(Boolean).join(' · ');
  }
  if (el.textContent !== msg) el.textContent = msg;
  el.hidden = false; dateBtn.setAttribute('aria-describedby', el.id);
}
function syncDateBtn() { const l = Scegli.dayLabel(dateEl.value); dateBtn.querySelector('span').textContent = l; dateBtn.setAttribute('aria-label', 'Giorno: ' + l); }
dateBtn.onclick = () => Scegli.giorno(dateBtn, { value: dateEl.value, min: dateEl.min || null, max: dateEl.max || null, onPick: v => { dateEl.value = v; dateEl.onchange(); } });
range.value = nowSecs();
const keyOf = () => [...active].join(',');
// Date selezionabili in «Programmato»: solo quelle coperte dai GTFS in archivio (il server le legge da data/gtfs/<servizio>/)
const ymdToIso = y => `${y.slice(0, 4)}-${y.slice(4, 6)}-${y.slice(6, 8)}`;
api('/api/dates').then(d => {
  if (d.min) dateEl.min = ymdToIso(d.min);
  if (d.max) dateEl.max = ymdToIso(d.max);
  clampDate();
}).catch(() => {});
function clampDate() {
  const v = dateEl.value; if (!v) { dateEl.value = localDate(); syncDateBtn(); return false; }
  if (dateEl.min && v < dateEl.min) { dateEl.value = dateEl.min; syncDateBtn(); return true; }
  if (dateEl.max && v > dateEl.max) { dateEl.value = dateEl.max; syncDateBtn(); return true; }
  return false;
}
const schedQS = () => mode === 'sched' ? `&secs=${encodeURIComponent(range.value)}&date=${encodeURIComponent(dateEl.value.replace(/\D/g, ''))}` : '';

// ---------------------------------------------------------------------------------------------------------------------
// MAPPA E LIVELLI
//   lineLayer = percorsi scelti dalla ricerca · tripLayer = percorso e fermate della corsa selezionata · stopLayer = pali delle fermate
// ---------------------------------------------------------------------------------------------------------------------
const map = L.map('map', { preferCanvas: true, zoomControl: false, attributionControl: false }).setView([45.437, 12.335], 12);
// niente pulsanti +/− dello zoom: rotella, doppio clic, tastiera (+/−) e pizzico
// × PER CANCELLARE IL TESTO in ogni campo (pianificatore, nome dei percorsi preferiti…): <span class="xwrap"><input>…<button data-x>.
// Il pulsante compare quando c'è testo; toccato svuota il campo, avvisa chi ascolta («input») e lascia il cursore nel campo.
// (La ricerca di fermate e linee ha il suo, #search-clear.)
{
  const sync = w => { const i = w.querySelector('input'), b = w.querySelector('[data-x]'); if (i && b) b.hidden = !i.value; };
  document.addEventListener('input', e => { const w = e.target.closest?.('.xwrap'); if (w) sync(w); });
  document.addEventListener('click', e => {
    const b = e.target.closest?.('[data-x]'); if (!b) return;
    const w = b.closest('.xwrap'), i = w?.querySelector('input'); if (!i) return;
    e.preventDefault(); e.stopPropagation();
    i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); i.focus(); sync(w);
  }, true);
}
// colonna dei pulsanti a destra: se non ci sta (tastiera, riga del Programmato, schermo basso) scorre; vedi #controls.scrolls in app.css
{
  const col = document.getElementById('controls');
  const chk = () => { const o = col.scrollHeight > col.clientHeight + 1; col.classList.toggle('scrolls', o); col.classList.toggle('more', o && col.scrollTop + col.clientHeight < col.scrollHeight - 2); };
  col.addEventListener('scroll', chk, { passive: true });
  new ResizeObserver(chk).observe(col); new MutationObserver(chk).observe(col, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
  addEventListener('resize', chk);
}
// l'attribuzione di OpenStreetMap è nel dock in basso (#credits): sempre visibile e mai coperta da pannelli o finestre
// updateWhenZooming: false = durante il pizzico non si scaricano le mattonelle dei livelli intermedi (meno dati, stessa immagine finale)
const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, updateWhenZooming: false }).addTo(map);
// AREA SERVITA (/api/area, area.js): fuori dal contorno intorno a tutte le fermate la mappa è oscurata, non ci si sposta oltre
// e non si scaricano mattonelle; lo zoom si allontana al massimo fino a vedere tutta l'area.
function applyArea(a) {
  if (!a || !Array.isArray(a.rings) || !Array.isArray(a.bbox) || a.bbox.length !== 4 || !a.bbox.every(Number.isFinite)) return;
  const ok = p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 90 && Math.abs(p[1]) <= 180;
  const rings = a.rings.filter(r => Array.isArray(r)).map(r => r.filter(ok)).filter(r => r.length >= 3);
  if (!rings.length) return;
  const b = L.latLngBounds([a.bbox[0], a.bbox[1]], [a.bbox[2], a.bbox[3]]);
  L.polygon([[[-85, -180], [-85, 180], [85, 180], [85, -180]], ...rings], { stroke: false, fillColor: '#0b1520', fillOpacity: 0.32, interactive: false }).addTo(map);
  L.polygon(rings, { fill: false, color: '#2f80ed', weight: 2, opacity: 0.75, interactive: false }).addTo(map);
  tiles.options.bounds = b.pad(0.1); tiles.redraw?.();
  map.setMaxBounds(b.pad(0.1)); map.options.maxBoundsViscosity = 1;
  const fitMin = () => map.setMinZoom(Math.max(8, map.getBoundsZoom(b, false) - 0));
  fitMin(); addEventListener('resize', fitMin);
}
fetch('/api/area', { cache: 'no-cache' }).then(r => r.ok ? r.json() : null).then(a => { try { applyArea(a); } catch { /* area facoltativa: la mappa funziona anche senza */ } }).catch(() => {});
const lineLayer = L.layerGroup().addTo(map), tripLayer = L.layerGroup().addTo(map), stopLayer = L.layerGroup().addTo(map), planLayer = L.layerGroup().addTo(map);
new ResizeObserver(() => map.invalidateSize({ animate: false })).observe($('wrap'));   // il dock cambia altezza (es. in modalità Programmato): la mappa si adegua

// Linea sulla mappa con contorno: resta leggibile anche se il colore è chiaro (es. bianco della linea 1) e in entrambi i temi
function drawLine(pts, k, layer, op) {
  const light = lum(k.rail) > .5;
  L.polyline(pts, { color: light ? '#14232b' : '#ffffff', weight: 8, opacity: .8, interactive: false }).addTo(layer);
  L.polyline(pts, { color: k.rail, weight: 4.5, opacity: op, interactive: false }).addTo(layer);
}

// ---------------------------------------------------------------------------------------------------------------------
// ZONA LIBERA DELLA MAPPA E CENTRATURA
// Pannelli, colonna dei controlli, scheda marea e barra di ricerca coprono parti della mappa. Per centrare un elemento (mezzo seguito, fermata)
// si calcola il rettangolo che resta LIBERO e si porta l'elemento al suo centro. Il rettangolo si ricalcola ogni volta dalle misure reali
// degli elementi a schermo, quindi vale per qualsiasi dimensione, orientamento o lingua (testi più lunghi = pannelli più alti).
// ---------------------------------------------------------------------------------------------------------------------
const PAD = 14, MIN_FREE = 150;
function freeBox(min = MIN_FREE) {
  const m = $('map').getBoundingClientRect();
  let box = { l: 0, t: 0, r: m.width, b: m.height };
  const els = [panel, $('ptab'), $('tide'), $('avvisi'), $('favs'), $('controls'), searchContainer, $('topleft')].filter(el => el && !el.hidden && el.offsetParent !== null && !(el === searchContainer && !el.classList.contains('expanded')));
  const rects = els.map(el => {
    let r = el.getBoundingClientRect();
    if (el.id === 'controls') {   // la colonna è trasparente tra un gruppo e l'altro: conta il riquadro dei soli gruppi
      const g = [...el.querySelectorAll('.group')].map(x => x.getBoundingClientRect()); if (!g.length) return null;
      r = { left: Math.min(...g.map(x => x.left)), right: Math.max(...g.map(x => x.right)), top: Math.min(...g.map(x => x.top)), bottom: Math.max(...g.map(x => x.bottom)) };
    }
    return { l: r.left - m.left, t: r.top - m.top, r: r.right - m.left, b: r.bottom - m.top };
  }).filter(Boolean).sort((a, b) => (b.r - b.l) * (b.b - b.t) - (a.r - a.l) * (a.b - a.t));
  for (const o of rects) {
    if (o.r <= box.l || o.l >= box.r || o.b <= box.t || o.t >= box.b) continue;                 // non interseca la zona libera
    // quattro modi di scansare l'elemento (tagliare un lato della zona libera): si sceglie quello che lascia più superficie
    const opts = [{ ...box, l: Math.max(box.l, o.r + PAD) }, { ...box, r: Math.min(box.r, o.l - PAD) }, { ...box, t: Math.max(box.t, o.b + PAD) }, { ...box, b: Math.min(box.b, o.t - PAD) }]
      .filter(x => x.r - x.l >= min && x.b - x.t >= min);
    if (!opts.length) continue;                                                                   // non scansabile senza ridurre troppo la zona: lo si ignora
    box = opts.sort((a, b) => (b.r - b.l) * (b.b - b.t) - (a.r - a.l) * (a.b - a.t))[0];
  }
  return { ...box, w: box.r - box.l, h: box.b - box.t, cx: (box.l + box.r) / 2, cy: (box.t + box.b) / 2 };
}
// Porta il punto ll al centro della zona libera (con zoom z, animato oppure no)
function focusOn(ll, z = map.getZoom(), animate = true) {
  const box = freeBox(), size = map.getSize(), off = L.point(box.cx - size.x / 2, box.cy - size.y / 2);
  const target = map.unproject(map.project(ll, z).subtract(off), z);
  if (!animate) map.setView(target, z, { animate: false });
  else if (z === map.getZoom()) map.panTo(target, { animate: true, duration: .6 });
  else map.flyTo(target, z, { duration: .8 });
}
// Se il punto è nascosto da un pannello o vicino al bordo della zona libera, lo si porta al centro; altrimenti non si muove nulla
function ensureVisible(ll) {
  const box = freeBox(), p = map.latLngToContainerPoint(ll), mx = Math.min(56, box.w / 4), my = Math.min(56, box.h / 4);
  if (p.x < box.l + mx || p.x > box.r - mx || p.y < box.t + my || p.y > box.b - my) focusOn(ll);
}
// i pannelli cambiano altezza quando arrivano i dati: se c'è qualcosa da tenere in vista lo si ricentra
let keepInView = null;                // () => LatLng | null
let refitT = null;
new ResizeObserver(() => {
  if (keepInView && !panel.hidden) { const ll = keepInView(); if (ll) ensureVisible(ll); }
  clearTimeout(refitT); refitT = setTimeout(() => Plan.refit?.(), 160);   // il foglio del pianificatore ha cambiato altezza: si reinquadra il percorso
}).observe(panel);

// ---------------------------------------------------------------------------------------------------------------------
// OROLOGIO E MODALITÀ «PROGRAMMATO»
// ---------------------------------------------------------------------------------------------------------------------
function updateClock() {
  if (mode !== 'live' || document.hidden) return;                    // pagina nascosta: niente lavoro (si aggiorna al ritorno)
  // v34: ora di Venezia anche se il telefono è su un altro fuso (gli orari di mezzi e percorsi sono sempre quelli di Venezia)
  const n = romeP();
  $('clock-time').innerHTML = `${p2(n.h)}:${p2(n.mi)}:<small>${p2(n.s)}</small>`;
}
setInterval(updateClock, 1000);
setInterval(() => { if (!document.hidden) tickEta(); }, 1000);   // «tra N min»: solo con la pagina visibile

const syncPlay = () => { $('tl-play').innerHTML = icon(isPlaying ? 'pause' : 'play'); $('tl-play').setAttribute('aria-label', isPlaying ? 'Pausa' : 'Avvia'); };
const stopPlay = () => { isPlaying = false; clearInterval(playTimer); syncPlay(); };
function applyTime(secs, force) {
  range.value = secs; $('tl-time').textContent = fmtSecs(secs);
  if (force || Math.abs(secs - lastLoadSecs) >= 5) { lastLoadSecs = secs; load(); if (current && current.t !== 'trip') loadDepartures(); }
}
$('tl-play').onclick = () => {
  isPlaying = !isPlaying; syncPlay(); clearInterval(playTimer);
  if (isPlaying) playTimer = setInterval(() => { if (document.hidden) return; const v = +range.value + +$('tl-speed').value; applyTime(v > 86400 ? 0 : v); }, 1000);   // in pausa con la pagina nascosta
};
$('tl-now').onclick = () => { stopPlay(); dateEl.value = localDate(); syncDateBtn(); applyTime(nowSecs(), true); };
range.oninput = () => applyTime(+range.value);
dateEl.onchange = () => {
  const moved = clampDate(); syncDateBtn();
  if (moved) { statusEl.className = 'warn'; statusEl.textContent = `Orari disponibili dal ${dateEl.min.split('-').reverse().join('/')} al ${dateEl.max.split('-').reverse().join('/')}`; }
  applyTime(+range.value, true);
};

// ---------------------------------------------------------------------------------------------------------------------
// MEZZI SULLA MAPPA
// ---------------------------------------------------------------------------------------------------------------------
const isUnk = v => v.line === '?';                                     // mezzo che il feed non associa a nessuna linea
const busHtml = v => badge(v.line, v.color, v.src, `${mode === 'sched' || v.sim ? ' sched' : ''}${v.old ? ' old' : ''}${v.idle ? ' idle' : ''}${isUnk(v) ? ' unk' : ''}${v.id === selVeh ? ' sel' : ''}`);
// MEZZI SENZA LINEA («?»): nascosti di norma (ingombrano e confondono); con il pulsante accanto a battelli e bus si mostrano, grigi e trasparenti.
// La scelta resta sul telefono.
const UNK_KEY = 'tpl.mezziSenzaLinea';
let showUnk = (() => { try { return localStorage.getItem(UNK_KEY) === '1'; } catch { return false; } })();
{ const t = $('unk-toggle'); t.checked = showUnk; t.addEventListener('change', () => { showUnk = t.checked; try { localStorage.setItem(UNK_KEY, showUnk ? '1' : '0'); } catch { /* facoltativo */ } render(); showStatus(lastMeta, mode, true); }); }
// PIANIFICATORE APERTO: sulla mappa solo i mezzi delle corse della soluzione mostrata (percorso.js: tripsShown); gli altri tornano alla chiusura
const planFilter = () => (current?.t === 'plan' && !panel.hidden ? Plan.tripsShown() : null);
const tip = v => `${vehIcon(v.src, v.label, 'sm', v.line)} <b>${esc(v.line)}</b>${v.headsign ? ' ' + icon('next', 'sm') + ' ' + esc(v.headsign) : ''}${v.label ? ' · ' + esc(vehName(v.src, v.label)) : ''}${v.idle ? (v.idle.why === 'corsa conclusa' ? ' · corsa conclusa' : v.idle.why === 'posizione bloccata' ? ' · posizione non aggiornata' : ' · non associato a una corsa') : v.old ? ' · dato non aggiornato' : ''}`;

// MOVIMENTO (fedele ai dati ricevuti)
// Regole: 1) la posizione vera è sempre l'ultimo rilevamento GPS; 2) il mezzo non va MAI oltre l'ultimo punto ricevuto
// (nessuna previsione: in laguna e in calle una proiezione in rettilineo darebbe posizioni inventate);
// 3) tra due rilevamenti percorre il tratto di linea inviato dal server (v.path, già agganciato al tracciato), a velocità
// costante e calibrata perché arrivi quando è atteso il rilevamento successivo; senza tracciato, va in linea retta fra i due punti.
// Il ritardo visivo è circa un intervallo di aggiornamento del feed: è il prezzo per non mostrare posizioni false.
const markers = new Map();
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const SNAP_M = 300;        // distanza oltre la quale il marker salta direttamente (cambio corsa, riconnessione)
const MAX_MPS = 30;        // limite di velocità visiva (108 km/h): evita scatti se si accumula ritardo
const mDist = (aLat, aLon, bLat, bLon) => Math.hypot((aLat - bLat) * 111000, (aLon - bLon) * 78000);
const polyLen = p => { let L = 0; for (let i = 1; i < p.length; i++) L += mDist(p[i - 1][0], p[i - 1][1], p[i][0], p[i][1]); return L; };

function render() {
  const keep = new Set(), now = performance.now(), pf = planFilter();
  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    if (!active.has(v.src) || !Number.isFinite(v.lat) || !Number.isFinite(v.lon)) continue;
    if (lineFilter && (v.src !== lineFilter.src || String(v.line) !== lineFilter.name)) continue;
    if (pf ? !pf.has(`${v.src}:${v.tripId}`) : (isUnk(v) && !showUnk && v.id !== selVeh)) continue;
    keep.add(v.id);
    const html = busHtml(v);
    let e = markers.get(v.id);

    if (!e) {   // nuovo mezzo
      const m = L.marker([v.lat, v.lon], { icon: L.divIcon({ className: 'bus-marker', iconSize: null, html }), keyboard: false })
        .bindTooltip(tip(v), { direction: 'top', offset: [0, -12] }).addTo(map), id = v.id;
      m.on('click', () => { const c = vehicles.find(x => x.id === id); if (c) openFromMap({ t: 'trip', v: vehSnap(c) }); });
      markers.set(v.id, { m, html, tipContent: tip(v), lat: v.lat, lon: v.lon, poly: [[v.lat, v.lon]], mps: 0, lastTs: v.ts || 0, lastArr: now, iv: POLL_MS * 2 });
      continue;
    }
    if (e.html !== html) { e.m.setIcon(L.divIcon({ className: 'bus-marker', iconSize: null, html })); e.html = html; }
    const newTip = tip(v);
    if (e.tipContent !== newTip) { e.m.setTooltipContent(newTip); e.tipContent = newTip; }

    if (mode !== 'live' || reduceMotion.matches) { e.lat = v.lat; e.lon = v.lon; e.poly = [[v.lat, v.lon]]; e.m.setLatLng([v.lat, v.lon]); continue; }   // orario, o «riduci movimento»: posizione diretta (anche meno CPU)

    // nuovo rilevamento? (si confronta col punto finale del percorso già in coda)
    const end = e.poly[e.poly.length - 1];
    if (mDist(end[0], end[1], v.lat, v.lon) < 3) continue;           // entro il rumore GPS: fermo
    if (mDist(e.lat, e.lon, v.lat, v.lon) > SNAP_M) { e.lat = v.lat; e.lon = v.lon; e.poly = [[v.lat, v.lon]]; e.m.setLatLng([v.lat, v.lon]); e.lastTs = v.ts || 0; e.lastArr = now; continue; }
    // intervallo tra rilevamenti: dai timestamp del feed se plausibili, altrimenti dagli arrivi
    const dFeed = v.ts && e.lastTs ? v.ts - e.lastTs : 0, dArr = now - e.lastArr;
    e.iv = Math.min(30000, Math.max(1500, 0.5 * e.iv + 0.5 * (dFeed >= 800 && dFeed <= 60000 ? dFeed : dArr)));
    e.lastTs = v.ts || e.lastTs; e.lastArr = now;
    // percorso: resto di quello in corso + tratto di linea fino al nuovo punto (o retta se il server non lo fornisce)
    const pts = Array.isArray(v.path) && v.path.length > 1 ? v.path.slice(1) : [];
    if (!pts.length || mDist(pts[pts.length - 1][0], pts[pts.length - 1][1], v.lat, v.lon) > 3) pts.push([v.lat, v.lon]);
    e.poly = e.poly.concat(pts);
    e.mps = Math.min(MAX_MPS, polyLen(e.poly) / (e.iv * 1.05 / 1000));
  }
  for (const [id, e] of markers) if (!keep.has(id)) { e.m.remove(); markers.delete(id); }
}

// Un fotogramma: avanza i mezzi lungo il loro percorso e, se l'inseguimento è attivo, scorre la mappa dolcemente verso il centro della zona libera.
// RISPARMIO DI BATTERIA: i mezzi si muovono di pochi pixel al secondo (a zoom 13 un bus a 36 km/h percorre meno di 1 pixel al secondo),
// quindi i fotogrammi sono pochi e dipendono dallo zoom: 2 al secondo da lontano, fino a 10 da vicinissimo; 30 mentre si segue un mezzo
// (la mappa scorre con lui).
// Si spostano solo i simboli nella parte di mappa visibile (gli altri riprendono il loro posto appena entrano in vista);
// con l'app in secondo piano non si disegna nulla.
const FPS_AT = z => z >= 17 ? 10 : z >= 16 ? 6 : z >= 15 ? 4 : 2;
let lastFrame = performance.now();
function frame(t) {
  const dt = Math.min(400, t - lastFrame); lastFrame = t;
  if (mode === 'live' && !document.hidden) {
    const view = map.getBounds().pad(0.15);
    for (const [id, e] of markers) {
      if (e.poly.length < 2) continue;                                  // arrivato: nessun lavoro
      let adv = e.mps * dt / 1000;                                      // metri da percorrere in questo fotogramma
      while (adv > 0 && e.poly.length > 1) {
        const a = e.poly[0], b = e.poly[1], seg = mDist(a[0], a[1], b[0], b[1]);
        if (adv >= seg) { adv -= seg; e.poly.shift(); }
        else { const f = adv / seg; e.poly[0] = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]; adv = 0; }
      }
      e.lat = e.poly[0][0]; e.lon = e.poly[0][1];
      if (id === selVeh || view.contains([e.lat, e.lon])) e.m.setLatLng([e.lat, e.lon]);
    }
  }
  const chase = follow && selVeh && !document.hidden;
  if (chase && Date.now() >= followAfter) {
    const e = markers.get(selVeh);
    if (e) {
      const box = freeBox(), p = map.latLngToContainerPoint(e.m.getLatLng()), dx = p.x - box.cx, dy = p.y - box.cy;
      if (Math.abs(dx) > 1.5 || Math.abs(dy) > 1.5) { const k = Math.min(1, dt / 350); map.panBy([dx * k, dy * k], { animate: false }); }   // scorrimento con attenuazione: nessuno scatto
    }
  }
  setTimeout(() => requestAnimationFrame(frame), Math.max(0, 1000 / (chase ? 30 : FPS_AT(map.getZoom())) - 8));
}
requestAnimationFrame(frame);

// Mezzi: in tempo reale arrivano dal flusso (solo le differenze, vedi più sotto); la richiesta completa resta per la modalità
// Programmato e come riserva se il flusso non è disponibile.
// MODALITÀ PROGRAMMATO, ORARI DI UN ALTRO GIORNO IN CARICAMENTO: niente mezzi di un altro giorno sulla mappa, ma un avviso chiaro al centro
function schedWait(on) {
  const el = $('maploading'); if (!el) return;
  if (on) { const l = Scegli.dayLabel(dateEl.value); el.querySelector('b').textContent = `Carico gli orari di ${l === 'Oggi' || l === 'Domani' ? l.toLowerCase() : l}…`; if (vehicles.length) { vehicles = []; render(); } }
  el.hidden = !on;
}
async function load() {
  const m = mode, key = keyOf(), selectedDay = dateEl.value;
  dateNote('loading');
  const noteCurrent = () => m === mode && key === keyOf() && selectedDay === dateEl.value;
  if (m !== 'sched') schedWait(false);
  if (m === 'live' && streamLive()) { vehicles = [...fleet.values()]; render(); return; }
  try {
    const d = await api(`/api/${m === 'sched' ? 'scheduled' : 'vehicles'}?src=${key}${schedQS()}`, { cache: m === 'sched' ? 'no-store' : 'no-cache' });
    if (m !== mode || key !== keyOf()) return;
    if (d.error && !d.vehicles) throw new Error(d.error);
    if (m === 'sched' && noteCurrent()) dateNote('result', d.coverage?.date === selectedDay.replace(/-/g, '') ? d.coverage.per : null);
    if (m === 'live') { fleet.clear(); for (const v of d.vehicles || []) if (v && typeof v.id === 'string') fleet.set(v.id, v); }
    const waiting = m === 'sched' && /Carico gli orari|occupato/i.test(d.error || '');
    if (!waiting) { vehicles = d.vehicles || []; render(); }
    showStatus(d, m); schedWait(waiting && /Carico gli orari/i.test(d.error || ''));
    if (waiting) { if (!ritenta('sched', () => { if (mode === 'sched') load(); })) schedFail(); }   // orari di quella data in caricamento
    else if (m === 'sched') riuscito('sched');
  } catch (e) {
    if (m === 'sched' && noteCurrent() && !e.loading && !e.busy) dateNote('error');
    if (m === 'sched' && (e.loading || e.busy)) { schedWait(!!e.loading); if (!ritenta('sched', () => { if (mode === 'sched') load(); })) schedFail(); return; }
    if (m === mode && !e.busy) { statusEl.className = 'err'; statusEl.textContent = 'Errore: ' + e.message; }
    if (!e.busy && !e.loading) staticiSenzaRete();
  }
}
function schedFail() { schedWait(false); if (mode === 'sched') { dateNote('error'); statusEl.className = 'err'; statusEl.textContent = 'Errore: ' + NON_ORA; } }
// stato in alto a sinistra (numero di mezzi, ora dei dati, avvisi sul feed); d = risposta completa o stato inviato dal flusso
let lastStatus = '', lastMeta = {};
function showStatus(d, m = mode, force = false) {
  lastMeta = d; if (force) lastStatus = '';
  if (d.version !== undefined && d.version !== staticVer) { staticVer = d.version; loadStatics(); }
  lastUpdate = d.updated || Date.now();
  const wait = [...active].filter(s => d.ready && !d.ready[s]);
  const counts = [...active].map(s => `<span class="cnt">${srcIcon(s, 'sm')}${vehicles.filter(v => v.src === s && (showUnk || !isUnk(v))).length}</span>`).join('');
  const notes = [];
  if (m === 'live' && d.sim?.length) notes.push('dati in tempo reale non disponibili: posizioni da orario');
  if (m === 'live' && d.stale?.length) notes.push('il feed ACTV non si aggiorna da diversi minuti');
  if (wait.length) notes.push(`in caricamento: ${wait.join(', ')}`);
  if (d.error) notes.push(d.error);
  const html = `${counts}<span>${m === 'sched' ? 'programmato' : 'mezzi'} · ${new Date(d.updated || Date.now()).toLocaleTimeString('it-IT', { timeZone: 'Europe/Rome' })}</span>${notes.map(n => `<span class="note">${esc(n)}</span>`).join('')}`;
  if (html === lastStatus && statusEl.className === (notes.length ? 'warn' : '')) return;   // nulla di nuovo: nessun ridisegno
  lastStatus = html; statusEl.className = notes.length ? 'warn' : ''; statusEl.innerHTML = html;
}

// ---------------------------------------------------------------------------------------------------------------------
// FERMATE SULLA MAPPA
// ---------------------------------------------------------------------------------------------------------------------
// la fermata (o la zona) mostrata nel pannello si evidenzia sulla mappa
const isStopSelected = id => {
  if (!current || current.t === 'trip') return false;
  if (current.t === 'zone') { const z = zones.get(current.key); return !!z && zoneOf.get(id) === z && (z.pick === '*' || z.letterOf.get(id) === z.pick); }
  return id === current.id;
};
let drawTimer = null;
const drawStopsSoon = () => { clearTimeout(drawTimer); drawTimer = setTimeout(drawStops, 120); };   // durante scorrimenti e inseguimento non si ridisegna a ogni fotogramma
function drawStops() {
  stopLayer.clearLayers();
  if (map.getZoom() < MIN_STOP_ZOOM) return;
  const b = map.getBounds().pad(.1); let n = 0;
  for (let i = 0; i < stops.length; i++) {
    const [id, name, lat, lon, src] = stops[i];
    if (!active.has(src) || !b.contains([lat, lon])) continue;
    if (++n > 2500) break;
    const selected = isStopSelected(id), warn = (groups.get(id) || [id]).some(Avvisi.hasAlert);
    L.circleMarker([lat, lon], { radius: selected ? 9 : warn ? 8 : 6, weight: selected ? 2.5 : warn ? 3.5 : 1.5, color: warn ? '#dc2626' : '#0f172a', fillColor: selected ? '#f5a623' : warn ? '#fde68a' : '#ffffff', fillOpacity: 0.95 })   // avviso in corso: bordo rosso e riempimento giallo
      .bindTooltip(`${srcIcon(src, 'sm')} ${esc(name)}${warn ? ' ' + icon('warn', 'sm') + ' avviso in corso' : ''}`).on('click', () => openFromMap(entryForStop(id, name, src))).addTo(stopLayer);
  }
}
map.on('moveend', drawStopsSoon);

// ---------------------------------------------------------------------------------------------------------------------
// DATI STATICI (linee, fermate) E PERCORSI
// ---------------------------------------------------------------------------------------------------------------------
const shapeCache = new Map();
// fermate, linee e tracciati: salvati sul telefono e riscaricati solo con una nuova versione dei GTFS, di preferenza dal CDN (fissi.js)
function loadStatics() {
  shapeCache.clear();
  Fissi.manifest(true).finally(() => {
    Fissi.routes().then(d => { if (d && !d.error) routesData = d; }).catch(() => {});
    Fissi.stops().then(d => { if (Array.isArray(d)) { buildZones(d); stops = mergeDuplicates(d); stopById.clear(); for (const s of stops) stopById.set(s[0], s); drawStops(); updateNear(); openLink(); setTimeout(guideBoot, 1200); } }).catch(() => {});
    setTimeout(() => OrariOggi.prepara(), 8000);                       // orari programmati di oggi salvati per l'uso senza rete (orarioggi.js)
  });
}
addEventListener('online', () => OrariOggi.prepara());
// SENZA RETE all'apertura (v33.12): il server non dà la versione dei dati, ma fermate e linee salvate nel telefono si usano lo stesso
// (fissi.js: ultimo indice salvato); quando torna la rete la versione vera arriva e, se è cambiata, si ricaricano
let staticiSalvati = false;
function staticiSenzaRete() { if (staticVer === -1 && !staticiSalvati) { staticiSalvati = true; loadStatics(); } }
if (navigator.onLine === false) setTimeout(staticiSenzaRete, 0);
setTimeout(staticiSenzaRete, 8000);                                   // server che non risponde: dopo 8 s si usano i dati salvati
async function showRoutes(ids, layer = lineLayer) {
  const tok = ++routeToken;
  layer.clearLayers();
  for (const id of ids) {
    if (!id) continue;
    let shapes = shapeCache.get(id);
    if (!shapes) {
      try { shapes = await Fissi.shapes(id); if (shapes?.length) shapeCache.set(id, shapes); }
      catch { continue; }
    }
    if (tok !== routeToken) return;
    const r = routesData[id] || {};
    for (const pts of shapes || []) drawLine(pts, colorInfo(r.color, r.name), layer, .9);
  }
}
$('linefilter').onclick = () => clearSearchState(true);
function setLineFilter(f) {
  lineFilter = f; const chip = $('linefilter');
  if (f) { chip.hidden = false; chip.innerHTML = `${badge(f.name, routesData[f.ids[0]]?.color, f.src)}<span>solo linea ${esc(f.name)}</span>${icon('close', 'sm')}`; chip.setAttribute('aria-label', `Mostra di nuovo tutte le linee (ora solo la ${f.name})`); showRoutes(f.ids); }
  else { chip.hidden = true; chip.innerHTML = ''; }
  render();
}
const clearRoutes = () => { routeToken++; lineLayer.clearLayers(); };

// ---------------------------------------------------------------------------------------------------------------------
// RICERCA
// ---------------------------------------------------------------------------------------------------------------------
const searchOpen = () => searchContainer.classList.contains('expanded');
function collapseSearch() { searchContainer.classList.remove('expanded'); searchToggleBtn.setAttribute('aria-expanded', 'false'); resultsEl.classList.remove('active'); }
// azzera testo, risultati e percorso scelto dalla ricerca
function clearSearchState(force = false) { if (lineFilter && !force) return; setLineFilter(null); filterEl.value = ''; $('search-clear').hidden = true; resultsEl.classList.remove('active'); resultsEl.innerHTML = ''; clearRoutes(); }
function setSearch(on) {
  searchContainer.classList.toggle('expanded', on); searchToggleBtn.setAttribute('aria-expanded', String(on));
  if (on) { Tide.close(); Livelli.close(); Avvisi.close(); Info.close(); Favs.close(); filterEl.focus(); if (!filterEl.value) emptySearch(); } else clearSearchState(true);
}
searchToggleBtn.onclick = e => { e.stopPropagation(); setSearch(!searchOpen()); };
document.addEventListener('click', e => { if (searchOpen() && !searchContainer.contains(e.target) && !searchToggleBtn.contains(e.target)) collapseSearch(); });
$('search-clear').onclick = () => { filterEl.value = ''; filterEl.dispatchEvent(new Event('input')); filterEl.focus(); };

const zoneItem = z => `<div class="search-item" role="option" tabindex="0" data-type="zone" data-key="${esc(z.key)}" data-name="${esc(z.name)}">${srcIcon(z.src)} <span>${esc(z.name)}</span><span class="muted">${z.letters.length} ${unitOf(z)[1]}</span></div>`;
filterEl.addEventListener('input', () => {
  $('search-clear').hidden = !filterEl.value;
  const q = filterEl.value.trim().toLowerCase().slice(0, 80), qn = norm(q);
  if (!q) { setLineFilter(null); clearRoutes(); emptySearch(); return; }
  const mzAll = [...zones.values()].filter(z => active.has(z.src) && z.norm.includes(qn)), mz = mzAll.slice(0, 8);
  const ms = stops.filter(s => active.has(s[4]) && snorm.get(s[0])?.includes(qn) && !mzAll.includes(zoneOf.get(s[0]))).slice(0, 8);
  const byLine = new Map();                                        // una voce per linea e servizio (le varianti con lo stesso numero si uniscono)
  for (const [id, r] of Object.entries(routesData)) if (active.has(r.src) && String(r.name).toLowerCase().includes(q)) {
    const k = r.src + '|' + r.name; (byLine.get(k) || byLine.set(k, { src: r.src, name: String(r.name), color: r.color, ids: [] }).get(k)).ids.push(id);
  }
  const rank = l => (l.name.toLowerCase() === q ? 0 : l.name.toLowerCase().startsWith(q) ? 1 : 2);
  const mrBy = src => [...byLine.values()].filter(l => l.src === src).sort((x, y) => rank(x) - rank(y) || x.name.localeCompare(y.name, 'it', { numeric: true })).slice(0, 14);
  let hs = '', hl = '';
  if (mz.length || ms.length) hs += '<div class="search-category">Fermate</div>' + mz.map(zoneItem).join('') + ms.map(s =>
    `<div class="search-item" role="option" tabindex="0" data-type="stop" data-id="${esc(s[0])}" data-name="${esc(s[1])}" data-lat="${+s[2]}" data-lon="${+s[3]}" data-src="${esc(s[4])}">${srcIcon(s[4])} <span>${esc(s[1])}</span></div>`).join('');
  for (const [src, title] of [['aut', 'Linee · Automobilistico e tram'], ['nav', 'Linee · Navigazione']]) {
    const list = mrBy(src); if (!list.length) continue;
    hl += `<div class="search-category">${title}</div>` + list.map(l =>
      `<div class="search-item" role="option" tabindex="0" data-type="route" data-src="${src}" data-ids="${esc(l.ids.join('\u0001'))}" data-name="${esc(l.name)}">${badge(l.name, l.color, src)} <span>Linea ${esc(l.name)}</span><span class="muted">solo questa linea</span></div>`).join('');
  }
  const linesFirst = [...byLine.values()].some(l => l.name.toLowerCase().startsWith(q));   // chi scrive "12" o "4L" cerca una linea: prima le linee
  const html = linesFirst ? hl + hs : hs + hl;
  resultsEl.innerHTML = html || '<div class="search-item muted">Nessun risultato trovato</div>';
  resultsEl.classList.add('active');
});
resultsEl.addEventListener('click', e => {
  const it = e.target.closest('.search-item');
  if (!it || !it.dataset.type) return;
  if (it.dataset.type === 'near') { collapseSearch(); const n = nearList[+it.dataset.k]; if (n) openNear(n); return; }
  if (it.dataset.type === 'fav') { collapseSearch(); openFav(it.dataset.k); return; }
  if (it.dataset.type === 'saved') { openSavedRoute(it.dataset.k); return; }
  filterEl.value = it.dataset.name; resultsEl.classList.remove('active');
  collapseSearch();
  if (it.dataset.type === 'zone') { const z = zones.get(it.dataset.key); if (z) { openFromMap({ t: 'zone', key: z.key, pick: '*' }); focusOn(L.latLng(z.center), 16); } }
  else if (it.dataset.type === 'stop') { openFromMap(entryForStop(it.dataset.id, it.dataset.name, it.dataset.src)); focusOn(L.latLng(+it.dataset.lat, +it.dataset.lon), 16); }
  else setLineFilter({ src: it.dataset.src, name: it.dataset.name, ids: it.dataset.ids.split('\u0001') });
});
// un tocco sulla mappa vuota chiude i percorsi della ricerca (se nessun pannello è aperto) e le finestre troppo grandi
map.on('click', e => { if (Plan.isPicking()) { Plan.pick(e.latlng); return; } if (!current && !searchOpen()) clearSearchState(); if (narrow()) { Tide.close(); Livelli.close(); Avvisi.close(); Info.close(); Favs.close(); } });

// ---------------------------------------------------------------------------------------------------------------------
// NAVIGAZIONE TRA PANNELLI
// Tre tipi di pannello: stop (fermata), zone (gruppo di pali), trip (corsa di un mezzo). Da un pannello si passa a un altro cliccando una riga
// (fermata -> corsa, corsa -> fermata): il pannello di partenza finisce in navStack e il link blu «indietro» lo riapre così com'era.
// Aprire un pannello dalla mappa (mezzo, palo, ricerca) riparte da zero.
// ---------------------------------------------------------------------------------------------------------------------
const NAV_MAX = 20;
const vehSnap = v => ({ id: v.id, key: v.key, src: v.src, tripId: v.tripId, routeId: v.routeId, line: v.line, color: v.color, label: v.label, headsign: v.headsign, dup: v.dup, dupWith: v.dupWith, idle: v.idle, lat: v.lat, lon: v.lon });
function entryForStop(id, name, src) {
  const z = zoneOf.get(id);
  if (z) return { t: 'zone', key: z.key, pick: z.letterOf.get(id) || '*' };
  const pid = aliasOf.get(id) || id, p = stopById.get(pid);                 // un codice secondario (es. "a richiesta") apre il palo principale con tutti i suoi codici
  return { t: 'stop', id: pid, name: p ? p[1] : name, src, ids: groups.get(pid) || null };
}
function describe(e) {   // testo del link «indietro»
  if (e.t === 'plan') return 'Percorso';
  if (e.t === 'stop') return e.name;
  if (e.t === 'zone') return zones.get(e.key)?.name || 'Zona';
  return `Linea ${e.v.line}${e.v.headsign ? ' · ' + e.v.headsign : ''}`;
}
function updateBack() {
  const top = navStack[navStack.length - 1];
  pback.hidden = !top;
  if (top) { pback.innerHTML = `${icon('back', 'sm')}<span>${esc(describe(top))}</span>`; pback.setAttribute('aria-label', 'Indietro: ' + describe(top)); }
}
function openFromMap(e) { navStack.length = 0; show(e); }
function openFromPanel(e) {
  if (current) { navStack.push(current.t === 'trip' ? { ...current, follow } : current); if (navStack.length > NAV_MAX) navStack.shift(); }
  show(e);
}
function goBack() { const e = navStack.pop(); if (e) show(e); else Nav.sync(); }
pback.onclick = e => { e.preventDefault(); goBack(); };

function show(e) {
  clearInterval(panelTimer); lastDeps = null; lastTrip = null;
  tripLayer.clearLayers(); setFollow(false); locator.release();          // aprire un pannello ferma l'inseguimento della mia posizione
  if (e.t !== 'trip') { selVeh = null; render(); }
  if (e.t !== 'plan') planLayer.clearLayers();
  current = e; panel.hidden = false; document.body.classList.add('has-panel'); if (narrow()) { Tide.close(); Livelli.close(); Avvisi.close(); Info.close(); Favs.close(); }
  chipsArea.innerHTML = ''; pstatus.textContent = ''; psub.textContent = ''; pbadge.innerHTML = '';
  pfollow.hidden = e.t !== 'trip';
  pfav.hidden = e.t === 'trip' || (e.t === 'plan' && !Plan.canSave()); pnotify.hidden = !(e.t === 'trip' && e.stop); notifyPick = false; rowPick = null;
  panel.classList.toggle('is-plan', e.t === 'plan'); document.body.classList.toggle('panel-plan', e.t === 'plan'); planBtn.setAttribute('aria-expanded', String(e.t === 'plan'));
  pplan.hidden = !(e.t === 'stop' || e.t === 'zone'); updateShare(e);
  updateBack(); updateFav(); updateBell();
  if (e.t === 'plan') { keepInView = null; Plan.show(e.opts || {}); e.opts = null; }
  else if (e.t === 'trip') showTrip(e); else showStopPanel(e);
  drawStops(); planLayout(); render(); Nav.sync();
}
function closePanel() {
  const hadTrip = current?.t === 'trip' || navStack.some(x => x.t === 'trip');
  navStack.length = 0; current = null; lastDeps = null; lastTrip = null; clearInterval(panelTimer);
  setFollow(false); tripLayer.clearLayers(); keepInView = null; Plan.clear(); panel.classList.remove('is-plan'); document.body.classList.remove('panel-plan'); planBtn.setAttribute('aria-expanded', 'false');
  if (selVeh) { selVeh = null; render(); }
  panel.hidden = true; document.body.classList.remove('has-panel'); chipsArea.innerHTML = '';
  if (hadTrip && !searchOpen()) clearSearchState();        // il percorso mostrato per la corsa sparisce; i percorsi di una ricerca ancora aperta restano
  drawStops(); planLayout(); render(); Nav.sync();
}
// PIANIFICATORE SUL TELEFONO: mentre si scelgono partenza, arrivo e opzioni il pannello occupa tutto lo schermo (la tastiera non copre più
// nulla e la mappa non serve); con le soluzioni torna un foglio in basso e la mappa mostra il percorso. «Scegli sulla mappa» lo toglie di mezzo.
// impaginazione del pianificatore: a tutto schermo sul telefono finché si compilano i campi; poi tre livelli (plv-form / plv-list /
// plv-det, vedi percorso.js) che abbassano il foglio per lasciare alla mappa il percorso intero; plv-tall = foglio alzato a mano
function planLayout() {
  const on = current?.t === 'plan' && !panel.hidden, lv = on ? Plan.level() : '';
  document.body.classList.toggle('plan-full', on && Plan.wantsFull());
  for (const k of ['form', 'list', 'det']) panel.classList.toggle('plv-' + k, lv === k);
  panel.classList.toggle('plv-vg', on && !!Viaggio.active() && Plan.inVg());
  panel.classList.toggle('plv-tall', on && Plan.isTall());
}
$('pclose').onclick = closePanel;

const refreshPanel = () => { if (!current || current.t === 'plan') return; if (current.t === 'trip') loadTrip(); else loadDepartures(); };   // il percorso si aggiorna da sé (ogni minuto)
const startPanelTimer = () => { clearInterval(panelTimer); panelTimer = setInterval(() => { if (!document.hidden && Date.now() - lastPushAt > 15000) refreshPanel(); }, 10000); };   // rete di sicurezza se il flusso tace   // rete di sicurezza se lo stream non arriva

// ---------------------------------------------------------------------------------------------------------------------
// PANNELLO FERMATA / ZONA
// ---------------------------------------------------------------------------------------------------------------------
// ids delle fermate del pannello aperto e relativi avvisi in corso
// Come nelle app di navigazione: in una fermata valgono (1) gli avvisi che la citano e (2) quelli sulle linee che vi fermano.
// In una zona con un pontile/corsia scelto valgono solo quelli di quel pontile e delle sue linee (a Piazzale Roma un avviso sulla linea per Martellago
// compare solo nella corsia di quella linea, non in tutta la zona).
const stopIds = e => {
  if (e.t !== 'zone') return e.ids || [e.id];
  const z = zones.get(e.key); if (!z) return [];
  return z.items.map(i => i.id).filter(id => !z.pick || z.pick === '*' || z.letterOf.get(id) === z.pick);
};
// linee che fermano qui (dai passaggi caricati, nel filtro scelto): chiavi "src:NOME" + elenco per la ricerca degli avvisi
function stopLines(e) {
  if (!lastDeps || lastDeps._e !== e) return [];                          // passaggi di un'altra fermata (ancora in caricamento): nessuna linea
  const ids = new Set(stopIds(e)), seen = new Map();
  for (const x of lastDeps.departures) if ((!x.stop || ids.has(x.stop)) && active.has(x.src)) seen.set(Avvisi.keyOf(x.src, x.line), { s: x.src, n: x.line });
  return [...seen.values()];
}
const stopAlerts = e => { const ls = stopLines(e); return { list: [...Avvisi.forStops(stopIds(e)), ...Avvisi.forLines(ls)].filter((a, i, l) => l.findIndex(b => b.id === a.id) === i), keys: new Set(ls.map(l => Avvisi.keyOf(l.s, l.n))) }; };
// titolo del pannello: SEMPRE su una riga; se il nome non entra scorre avanti e indietro (come le righe dei passaggi)
const titleHtml = (lead, text, extra = '') => `${lead}<span class="ph-tx"><span class="mq">${esc(text)}</span></span>${extra}`;
function setTitle(html) { if (pname.innerHTML !== html) { pname.innerHTML = html; requestAnimationFrame(() => marquee(pname)); } }
const stopTitle = (e, z = e.t === 'zone' ? zones.get(e.key) : null) => titleHtml(srcIcon(z ? z.src : e.src), z ? z.name : e.name, Avvisi.anyAlarm(stopAlerts(e).list) ? `<span class="warn-i" title="Avviso in corso">${icon('warn', 'sm')}</span>` : '');
function showStopPanel(e) {
  const z = e.t === 'zone' ? zones.get(e.key) : null;
  if (e.t === 'zone' && !z) { plist.innerHTML = '<p class="muted pad">Zona non più disponibile.</p>'; return; }
  if (z) z.pick = e.pick || '*';
  setTitle(stopTitle(e, z));
  plist.innerHTML = '<p class="muted pad">Caricamento…</p>';
  const ll = z ? L.latLng(z.center) : (() => { const s = stops.find(x => x[0] === e.id); return s ? L.latLng(s[2], s[3]) : null; })();
  keepInView = ll ? () => ll : null;
  loadDepartures(); startPanelTimer();
}
async function loadDepartures() {
  const e = current; if (!e || (e.t !== 'stop' && e.t !== 'zone')) return;   // solo fermate e zone (non corsa né pianificatore)
  const z = e.t === 'zone' ? zones.get(e.key) : null;
  const url = z ? '/api/zone?ids=' + encodeURIComponent(z.items.map(i => i.id).join(','))
    : e.ids?.length > 1 ? '/api/zone?ids=' + encodeURIComponent(e.ids.join(',')) : '/api/stop?id=' + encodeURIComponent(e.id);
  try {
    const d = await api(url + schedQS());                                 // url ha sempre già «?»: i parametri si aggiungono con «&»
    if (d.error) throw new Error(d.error);
    if (current !== e) return;
    lastDeps = d; d._e = e; renderDepartures(); riuscito('stop');
  } catch (err) {
    if (current !== e) return;
    const mine = lastDeps && lastDeps._e === e;
    // orari di un altro giorno in caricamento: le partenze vecchie spariscono (sono di un altro giorno) e resta l'attesa, ben visibile
    if ((err.loading || (err.busy && !mine)) && ritenta('stop', () => { if (current === e) loadDepartures(); })) {
      const loadingDay = Scegli.dayLabel(dateEl.value);
      const safeLoadingDay = esc(loadingDay);
      plist.innerHTML = `<div class="pp-wait${err.loading ? ' big' : ''}" role="status" aria-live="polite"><span class="spin" aria-hidden="true"></span><span><b>${err.loading ? `Carico gli orari di ${(l => (l === 'Oggi' || l === 'Domani' ? l.toLowerCase() : l))(safeLoadingDay)}…` : 'Server occupato'}</b><small>${err.loading ? 'Le partenze compaiono appena gli orari sono pronti: la prima volta può volerci fino a un minuto.' : 'Riprovo tra pochi secondi.'}</small></span></div>`;
      if (err.loading) lastDeps = null;
      return;
    }
    // SENZA RETE (orarioggi.js): solo gli orari programmati di oggi salvati nel telefono, dichiarati come tali; mai dati vecchi come attuali
    if (mode === 'live' && !err.loading && !err.busy && (navigator.onLine === false || err instanceof TypeError)) {
      const ids = z ? z.items.map(i => i.id) : e.ids?.length ? e.ids : [e.id];
      const d = await OrariOggi.perFermate(ids, Date.now(), { nome: stopLabel, linea: (src, r) => routesData[`${src}:${r}`] || null }).catch(() => null);
      if (current !== e) return;
      if (d) { d.offline = true; d._e = e; lastDeps = d; renderDepartures(); return; }
      plist.innerHTML = '<p class="late pad">Senza connessione: gli orari di oggi di questa fermata non sono salvati nel telefono. Si aggiornano da soli appena torna la rete.</p>';
      return;
    }
    if (!(err.busy && mine)) plist.innerHTML = `<p class="late pad">Dati non disponibili: ${esc(err.loading ? NON_ORA : err.message)}</p>`;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// RIGHE DEL PANNELLO FERMATA (v23): tre righe per passaggio
//   1) destinazione · 2) fermate successive (scorrono di continuo, sempre verso sinistra) · 3) corsia/pontile · stato · mezzo
//   a destra l'orario: se cambia, quello programmato barrato SOPRA quello previsto; sotto «Tra N min»; poi la campanella.
// Sezioni: «Partiti da poco» (3 minuti, una riga ciascuno) e «Prossime partenze», in ordine di orario o raggruppate per linea e
// destinazione (un tocco sul gruppo mostra tutti i suoi passaggi).
// ---------------------------------------------------------------------------------------------------------------------
const destOf = h => String(h || '').replace(/\s*["“”'‘’][A-Za-z0-9]{1,2}["“”'‘’]\s*$/, '');   // senza la lettera del pontile di arrivo
// stato del passaggio (stesse diciture del pannello della corsa)
function depState(x, live) {
  if (x.cancel) return { cls: 'late', txt: x.cancel === 'trip' ? 'Corsa soppressa' : 'Fermata saltata', long: '' };
  if (!live || x.done) return { cls: '', txt: '', long: '' };
  if (!x.live) return { cls: 'sched', txt: 'Da orario', long: '' };
  // stima senza prove da almeno 10 minuti (mezzo non rilevato o fuori percorso): l'ultimo ritardo noto resta, non cresce, e lo si dice
  const u = uncOf(x);
  if (u) return { cls: 'unc', txt: u.txt, long: `${u.long}. Ultimo ritardo noto: ${delayInfo(x.delay).long}.` };
  const di = delayInfo(x.delay); return { cls: di.cls, txt: di.txt, long: di.long };
}
// stima non confermata (server: tracker.js): «fermo» = il mezzo non si muove (il ritardo che cresce è vero); senza dati / fuori percorso =
// ultimo ritardo noto, bloccato. Ritorna il testo breve e quello per i lettori di schermo, o null
const minTxt = m => (m === 1 ? '1 min' : `${m} min`);
function uncOf(x) {
  const s = x && x.stale; if (!s) return null;
  if (s.why === 'fermo') return null;                                                    // vedi stillOf: il dato è vero
  return s.why === 'fuori' ? { txt: `Fuori percorso da ${minTxt(s.min)}`, long: `mezzo fuori dal percorso della linea da ${s.min} minuti` }
    : { txt: `Nessun dato da ${minTxt(s.min)}`, long: `dati del mezzo non aggiornati da ${s.min} minuti` };
}
const stillOf = x => (x?.stale?.why === 'fermo' ? `Fermo da ${minTxt(x.stale.min)}` : '');
// riga 3: corsia/pontile · stato · mezzo (ordine di sempre), con lo scorrimento avanti e indietro se non entra
function stateLine(x, z, live) {
  const st = depState(x, live), vName = live && x.vehicle ? vehName(x.src, x.vehicle) : '', still = live && !x.done ? stillOf(x) : '';
  const parts = [st.txt ? `<span class="dst ${st.cls}">${esc(st.txt)}</span>` : '', still ? `<span class="dst unc">${esc(still)}</span>` : '', vName ? `<span class="dvh">${esc(vName)}</span>` : ''].filter(Boolean).join('<span class="dsep"> · </span>');
  return `<div class="dn d-l3"${st.long ? ` title="${esc(st.long)}"` : ''}>${z ? ptHtml(z.letterOf.get(x.stop), true) : ''}${x.isRequest ? '<span class="req-tag">A richiesta</span>' : ''}<span><span class="mq">${parts}</span></span></div>`;
}
// riga 2: fermate successive dal server (elenco condiviso tra le corse con le stesse fermate: lastDeps.nexts[x.nx])
function nextLine(x) {
  const v = x.nx && lastDeps?.nexts?.[x.nx];
  if (!v || !Array.isArray(v.s) || !v.s.length) return `<div class="d-l2"><span class="d-nx">${icon('next', 'sm')}<span>prossima fermata: capolinea</span></span></div>`;
  const items = v.s.map(it => Array.isArray(it) && Array.isArray(it[1]) ? `<b>${esc(it[0])}:</b> ${it[1].map(esc).join(' · ')}` : esc(it));
  if (v.m) items.push('…');
  const txt = items.join('<i class="d-ar" aria-hidden="true">›</i>');
  return `<div class="d-l2"><span class="tk" title="Fermate successive"><span class="tki"><span class="d-nx">${icon('next', 'sm')}<span>${txt}</span></span></span></span></div>`;
}
// colonna dell'orario: programmato barrato sopra (se cambia), previsto sotto, poi «Tra N min»
function timeCol(x, live) {
  const st = depState(x, live), changed = live && !x.done && Math.abs(x.delay) >= 1 && !x.cancel, unc = live && !x.done && !!uncOf(x);
  const past = unc && x.expMs && x.expMs < Date.now(), ticks = live && x.expMs && !unc;
  return `<div class="dt dt3"><span class="sched-crossed${changed ? '' : ' sp'}"${changed ? '' : ' aria-hidden="true"'}>${changed ? esc(x.sched) : ''}</span>`
    + `<strong class="${st.cls === 'sched' ? '' : st.cls}"${unc ? ' title="Orario stimato con l\'ultimo dato disponibile"' : ''}>${unc ? '~' : ''}${esc(live ? x.exp : x.sched)}</strong>`
    + `<div class="in-min" data-exp="${ticks ? Math.round(x.expMs) : ''}" data-ph="${live ? esc(x.phase || '') : ''}">${esc(past ? 'Atteso' : etaText(unc ? null : x.phase, x.expMs, x.tIn, live))}</div></div>`;
}
// mattonella della linea con avviso (in alto a destra) e fonte del passaggio (in basso a sinistra: onde = rilevato, orologio = orario)
const badgeCol = (x, live) => `<span class="bw">${badge(x.line, x.color, x.src)}${Avvisi.lineHasAlert(x.src, x.line) ? `<span class="bdot" title="Avviso sulla linea ${esc(x.line)}">${icon('warn', 'sm')}</span>` : ''}`
  + (live && !x.cancel && !x.done ? (u => `<span class="bsrc ${x.live ? (u ? 'on unc' : 'on') : ''}" title="${x.live ? (u ? 'Dato in tempo reale non aggiornato' : 'Mezzo rilevato in tempo reale') : 'Orario programmato: mezzo non rilevato'}">${icon(x.live ? 'live' : 'clock', 'sm')}</span>`)(uncOf(x)) : '') + '</span>';
const rowData = x => `data-trip="${esc(x.tripId)}" data-src="${esc(x.src)}" data-stop="${esc(x.stop || '')}" data-veh="${esc(x.veh || '')}"`;
const pickAfter = x => (rowPick && rowPick.trip === `${x.src}:${x.tripId}` && rowPick.stop === x.stop ? pickHtml(x.stop) : '');
// passaggio completo (vista «Orario»)
function depRow(x, z, live) {
  return `<div class="dep d3 go${x.cancel ? ' cx' : ''}" ${rowData(x)} role="button" tabindex="0" title="Apri il percorso della corsa">`
    + badgeCol(x, live)
    + `<div class="dm"><div class="dh"><span class="mq">${esc(destOf(x.headsign))}</span></div>${nextLine(x)}${stateLine(x, z, live)}</div>`
    + timeCol(x, live) + bellHtml(x, live) + '</div>' + pickAfter(x);
}
// gruppo (vista «Per linea»): il primo passaggio, il numero dei passaggi e la freccia; aperto mostra tutti i passaggi
function groupRow(g, z, live, open) {
  const x = g.list[0], n = g.list.length;
  let h = `<div class="dep d3 grp${open ? ' open' : ''}" data-g="${esc(g.key)}" role="button" tabindex="0" aria-expanded="${open}" title="${open ? 'Chiudi' : 'Mostra tutti i passaggi'}">`
    + badgeCol(x, live)
    + `<div class="dm"><div class="dh"><span class="mq">${esc(destOf(x.headsign))}</span></div>${nextLine(x)}${stateLine(x, z, live)}</div>`
    + timeCol(x, live) + `<span class="gchev" aria-label="${n} ${n === 1 ? 'passaggio' : 'passaggi'}">${n > 1 ? `<b>${n}</b>` : ''}${icon('chev', 'sm chev')}</span></div>`;
  if (open) h += `<div class="gl" role="group" aria-label="Passaggi della linea ${esc(x.line)} per ${esc(destOf(x.headsign))}">`
    + g.list.map(y => `<div class="dep d3s go${y.cancel ? ' cx' : ''}" ${rowData(y)} role="button" tabindex="0" title="Apri il percorso della corsa">${stateLine(y, z, live)}${timeCol(y, live)}${bellHtml(y, live)}</div>${pickAfter(y)}`).join('') + '</div>';
  return h;
}
// partito da poco: una riga, attenuata
function pastRow(x, live) {
  const ago = live && x.done && x.expMs ? Math.max(0, Math.round((Date.now() - x.expMs) / 60000)) : null;
  const when = ago != null ? (ago < 1 ? 'partito ora' : `partito ${ago === 1 ? '1 minuto' : ago + ' minuti'} fa`) : `orario ${esc(x.sched)}${live && !x.live ? ' · da orario' : ''}`;
  return `<div class="dep d1 go" ${rowData(x)} role="button" tabindex="0" title="Corsa già partita: apri il percorso">${badge(x.line, x.color, x.src)}<span class="d1n"><span class="mq">${esc(destOf(x.headsign))}</span></span><span class="d1w">${when}</span></div>`;
}
// «Partiti da poco»: sezione chiusa (solo il titolo con il numero) o aperta, come i gruppi; scelta ricordata sul telefono
const PAST_KEY = 'tpl.partiti';
let pastOpen = (() => { try { return localStorage.getItem(PAST_KEY) === '1'; } catch { return false; } })();
const VIEW_KEY = 'tpl.vista';
let depView = (() => { try { return localStorage.getItem(VIEW_KEY) === 'linea' ? 'linea' : 'orario'; } catch { return 'orario'; } })();
const viewSwitch = () => `<span class="vsw" role="group" aria-label="Come mostrare i passaggi">`
  + `<button type="button" data-view="orario" aria-pressed="${depView === 'orario'}" class="${depView === 'orario' ? 'on' : ''}">${icon('clock', 'sm')}Orario</button>`
  + `<button type="button" data-view="linea" aria-pressed="${depView === 'linea'}" class="${depView === 'linea' ? 'on' : ''}">${icon('route', 'sm')}Per linea</button></span>`;
// elenco completo: partiti da poco, poi prossime partenze (in ordine di orario o per linea)
function depListHtml(rows, z, live) {
  const past = [], next = [];
  for (const x of rows) (x.done || (x.tSec < -30 && !x.atStop && x.phase !== 'at' && x.phase !== 'departing') ? past : next).push(x);
  let h = '';
  if (past.length) {
    const last = past.slice(-6), n = last.length;
    h += `<button type="button" class="d3h pastsw${pastOpen ? ' open' : ''}" data-past aria-expanded="${pastOpen}"${pastOpen ? ' aria-controls="pastlist"' : ''} title="${pastOpen ? 'Nascondi' : 'Mostra'} le corse partite da poco">`
      + `<span>Partiti da poco</span><span class="gchev" aria-label="${n} ${n === 1 ? 'corsa' : 'corse'}"><b>${n}</b>${icon('chev', 'sm chev')}</span></button>`;
    if (pastOpen) h += `<div id="pastlist" role="group" aria-label="Corse partite da poco">` + last.map(x => pastRow(x, live)).join('') + '</div>';
  }
  h += `<div class="d3h"><span>Prossime partenze</span>${viewSwitch()}</div>`;
  if (!next.length) return h + '<p class="muted pad center">Nessun passaggio.</p>';
  if (depView === 'orario') return h + next.map(x => depRow(x, z, live)).join('');
  const groups = new Map();
  for (const x of next) { const k = `${x.src}|${x.line}|${norm(destOf(x.headsign).toLowerCase())}`; (groups.get(k) || groups.set(k, { key: k, list: [] }).get(k)).list.push(x); }
  if (current.openGroup && !groups.has(current.openGroup)) current.openGroup = null;   // il gruppo aperto non c'è più
  return h + [...groups.values()].map(g => groupRow(g, z, live, g.key === current.openGroup)).join('');
}
// riga delle fermate successive: scorrimento continuo verso sinistra (testo ripetuto due volte), velocità costante; la fase dipende
// dall'orologio, così gli aggiornamenti dell'elenco ogni pochi secondi non la fanno ripartire. Con «riduci movimento»: ferma, coi puntini.
const TK_PX_S = 38;
// fuori vista lo scorrimento si ferma (meno lavoro per il telefono); l'osservatore si azzera a ogni disegno dell'elenco
const tkIO = 'IntersectionObserver' in window ? new IntersectionObserver(es => { for (const e of es) e.target.classList.toggle('off', !e.isIntersecting); }, { root: plist }) : null;
function ticker(root) {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
  tkIO?.disconnect();
  for (const t of root.querySelectorAll('.tk')) {
    const inner = t.firstElementChild; if (!inner || inner.dataset.on) continue;
    const w = inner.firstElementChild.getBoundingClientRect().width;
    if (still || w <= t.clientWidth + 1) { t.classList.add('fit'); continue; }
    const copy = inner.firstElementChild.cloneNode(true); copy.setAttribute('aria-hidden', 'true'); inner.appendChild(copy);
    const d = (w + 32) / TK_PX_S;                                            // 32 = spazio tra la fine e il nuovo inizio
    inner.style.animationDuration = d.toFixed(2) + 's'; inner.style.animationDelay = `-${((Date.now() / 1000) % d).toFixed(2)}s`;
    inner.dataset.on = '1'; t.classList.add('run'); tkIO?.observe(t);
  }
}
// campanella su ogni passaggio (solo tempo reale, corse non ancora partite né soppresse): avviso di arrivo di QUELLA corsa a QUESTA fermata
function bellHtml(x, live) {
  if (!live || x.done || x.cancel || !x.stop) return '<span class="dep-bell-sp" aria-hidden="true"></span>';
  const w = Notify.find(`${x.src}:${x.tripId}`, x.stop), lab = w ? `Avviso attivo (${w.lead} min prima): tocca per disattivarlo` : `Avvisami dell'arrivo della linea ${x.line} delle ${x.sched}`;
  return `<button type="button" class="dep-bell${w ? ' on' : ''}" data-bell aria-pressed="${!!w}" aria-label="${esc(lab)}" title="${esc(lab)}">${icon('bell', 'sm')}</button>`;
}
const pickHtml = stop => `<div class="dep-pick" role="group" aria-label="Quando avvisarti"><span>${icon('bell', 'sm')}Avvisami prima dell'arrivo a <b>${esc(stopLabel(stop))}</b>:</span>`
  + `<div class="chips">${[2, 5, 10, 15].map(m => `<button type="button" class="chip all" data-lead="${m}">${m} min</button>`).join('')}<button type="button" class="nlink" data-ncancel>Annulla</button></div></div>`;
let rowPick = null;
const styleOf = (line, color, src) => { const k = colorInfo(color, line); return { shape: src === 'aut' ? 'tile' : 'circle', bg: k.c, fg: k.ink }; };
// TESTI TROPPO LUNGHI (destinazione e riga sotto): scorrono avanti e indietro invece di essere tagliati. La fase dell'animazione dipende
// dall'orologio, così gli aggiornamenti dell'elenco (ogni pochi secondi) non la fanno ripartire da capo. Con «riduci movimento»: puntini.
function marquee(root) { Scorri.run(root); }                              // scorri.js: lo stesso meccanismo in tutta l'app

function renderDepartures() {
  if (!lastDeps || !current || (current.t !== 'stop' && current.t !== 'zone')) return;   // mai nel pannello della corsa o del pianificatore
  const live = mode === 'live', z = current.t === 'zone' ? zones.get(current.key) : null;
  psub.textContent = (z ? `${z.letters.length} ${unitOf(z)[1]} · ` : '') + (lastDeps.offline ? 'Senza rete · orari programmati' : live ? (lastDeps.liveUpdated ? 'Live' : 'Live · in attesa dei dati') : 'Orario') + (lastDeps.note ? ` · ${lastDeps.note}` : '');
  const rows = lastDeps.departures.map(x => ({ ...x, tIn: live ? x.expIn : x.schedIn, tSec: live ? x.expSec : x.schedIn * 60 }))
    .filter(x => !x.arrival && x.tSec >= -200 && x.tIn <= 120 && active.has(x.src) && (live || !x.done))   // partiti: al massimo da 3 minuti
    .filter(x => !z || z.pick === '*' || z.letterOf.get(x.stop) === z.pick)
    .sort((a, b) => a.tSec - b.tSec).slice(0, z ? 60 : 30);
  const keepX = chipsArea.querySelector('.chips')?.scrollLeft || 0;          // filtri su una riga scorrevole (telefoni): non si torna all'inizio a ogni aggiornamento
  chipsArea.innerHTML = z ? `<div class="chips"><span class="muted">${unitOf(z)[0]}</span>`
    + `<button class="chip all${z.pick === '*' ? ' on' : ''}" data-p="*" aria-pressed="${z.pick === '*'}">Tutti</button>`
    + z.letters.map(l => `<button class="chip sq${z.pick === l ? ' on' : ''}" data-p="${esc(l)}" aria-pressed="${z.pick === l}" aria-label="${unitOf(z)[0]} ${esc(l)}">${esc(l)}</button>`).join('') + '</div>' : '';
  { const ch = chipsArea.querySelector('.chips'); if (ch) { ch.scrollLeft = keepX; const on = ch.querySelector('.chip.on'); if (on) { const r = on.getBoundingClientRect(), cr = ch.getBoundingClientRect(); if (r.left < cr.left || r.right > cr.right) ch.scrollLeft += r.left - cr.left - cr.width / 2 + r.width / 2; } } }
  const al = stopAlerts(current);                                                           // avvisi in corso su queste fermate e sulle loro linee: (!) nel titolo e righe cliccabili
  setTitle(stopTitle(current, z));
  requestAnimationFrame(() => { marquee(plist); ticker(plist); });
  // chi usa la tastiera non perde il punto in cui era (titolo «Partiti da poco», gruppo, interruttore della vista) a ogni aggiornamento
  const fa = document.activeElement, fsel = fa && plist.contains(fa) ? (fa.matches('[data-past]') ? '[data-past]' : fa.dataset.g ? `.grp[data-g="${CSS.escape(fa.dataset.g)}"]` : fa.dataset.view ? `[data-view="${CSS.escape(fa.dataset.view)}"]` : null) : null;
  const offNote = lastDeps.offline ? '<p class="av-note off-note" role="status"><b>Senza connessione:</b> solo gli orari programmati di oggi salvati nel telefono, senza ritardi, mezzi né soppressioni.</p>' : '';
  // v34: fermata segnalata sospesa o spostata da un avviso: i passaggi restano (i dati ACTV di solito non li tolgono), ma va detto chiaramente
  const ids = new Set(stopIds(current)), sosp = al.list.find(a => (a.effect === 'no_service' || a.effect === 'stop_moved') && (a.stops || []).some(id => ids.has(id)));
  const sospNote = sosp ? `<p class="pp-sosp" role="note">${icon('warn', 'sm')}<span>${sosp.effect === 'stop_moved' ? 'Un avviso segnala questa fermata come spostata: i passaggi sono quelli della fermata solita, controlla l\'avviso per sapere dove salire.' : 'Un avviso segnala questa fermata come sospesa: i passaggi restano in elenco, ma i mezzi potrebbero non fermarsi.'}</span></p>` : '';
  plist.innerHTML = offNote + sospNote + Avvisi.strikeNoteHtml(Avvisi.strikeFor(Date.now(), Date.now() + 3 * 3600e3)) + al.list.map(a => Avvisi.rowHtml(a, al.keys)).join('') + depListHtml(rows, z, live);
  if (fsel) plist.querySelector(fsel)?.focus({ preventScroll: true });
  if (live && !guidePanelWait && !Guida.active() && plist.querySelector('.dep.d3')) {   // prima fermata aperta: guida del pannello (una volta)
    guidePanelWait = setTimeout(() => { guidePanelWait = null; if (!panel.hidden && current && (current.t === 'stop' || current.t === 'zone') && mode === 'live') Guida.panelReady(); }, 800);
  }
}
chipsArea.addEventListener('click', e => {
  if (current?.t === 'plan') return;                                     // modulo percorso.js
  if (e.target.closest('[data-lead],[data-nstop],[data-ncancel]')) return onNotifyBar(e);
  const chip = e.target.closest('.chip');
  if (chip && current?.t === 'zone') { const z = zones.get(current.key); if (z) { z.pick = current.pick = chip.dataset.p; drawStops(); renderDepartures(); } }
});
plist.addEventListener('click', e => {
  if (current?.t === 'plan') return;                                     // modulo percorso.js
  const av = e.target.closest('.alert-row'); if (av) return Avvisi.openAlert(av.dataset.av);
  if (e.target.closest('[data-bell],.dep-pick')) return onRowBell(e);
  if (e.target.closest('[data-past]') && current && current.t !== 'trip') { pastOpen = !pastOpen; try { localStorage.setItem(PAST_KEY, pastOpen ? '1' : '0'); } catch { /* facoltativo */ } renderDepartures(); return; }
  const vb = e.target.closest('[data-view]');
  if (vb && current && current.t !== 'trip') { depView = vb.dataset.view === 'linea' ? 'linea' : 'orario'; try { localStorage.setItem(VIEW_KEY, depView); } catch { /* facoltativo */ } renderDepartures(); return; }
  const grp = e.target.closest('.grp');
  if (grp && current && current.t !== 'trip') { current.openGroup = current.openGroup === grp.dataset.g ? null : grp.dataset.g; rowPick = null; renderDepartures(); return; }
  const dep = e.target.closest('.dep.go');
  if (dep && current && current.t !== 'trip') return openDeparture(dep.dataset);
  if (e.target.closest('.seg-toggle') && current?.t === 'trip') { current.segAll = !current.segAll; renderTrip(true); return; }   // tutta la corsa / solo il tratto
  const row = e.target.closest('.st'); if (!row || !lastTrip) return;
  const s = lastTrip.stops[+row.dataset.i]; if (!s) return;
  openFromPanel(entryForStop(s.id, s.name, lastTrip.trip.src));          // dalla corsa alla fermata (con «indietro» alla corsa)
  if (s.lat != null) focusOn(L.latLng(s.lat, s.lon), Math.max(map.getZoom(), 16));
});

// Dalla riga di un passaggio si apre la corsa e si segue il mezzo (se la mappa ne ha la posizione)
function openDeparture(ds) {
  const src = ds.src, tripId = ds.trip, stop = ds.stop, veh = ds.veh;
  const x = lastDeps && lastDeps.departures.find(d => d.tripId === tripId && d.src === src && (!stop || d.stop === stop) && (!veh || (d.veh || '') === veh)); if (!x) return;
  const v = (veh && vehicles.find(c => c.src === src && c.key === veh)) || vehicles.find(c => c.src === src && c.tripId === tripId && !c.co)
    || { id: null, src, tripId, routeId: null, line: x.line, label: x.vehicle, headsign: x.headsign, color: x.color };
  openFromPanel({ t: 'trip', v: vehSnap(v), follow: !!v.id, stop: x.stop && !x.done ? x.stop : null, stopName: x.stop ? stopLabel(x.stop) : null });   // corsa già partita da qui: niente campanella
}

// ---------------------------------------------------------------------------------------------------------------------
// PANNELLO CORSA (mezzo)
// ---------------------------------------------------------------------------------------------------------------------
// mezzo staccato dalla corsa che dichiara (server: assign.js e live.js), con il motivo
function idleText(i) {
  const t = i.trip ? ` delle ${esc(i.trip)}` : '';
  if (i.why === 'corsa conclusa') return `Questo mezzo ha concluso la corsa${t}: finché non indica la corsa successiva non viene associato a nessuna corsa (in attesa al capolinea, in trasferimento o a fine servizio).`;
  if (i.why === 'posizione bloccata') return `La posizione di questo mezzo non si aggiorna: le coordinate sono ferme da tempo lontano dalle fermate. Non viene usata per la corsa${t}, che è mostrata con le previsioni ACTV o con l'orario programmato. Torna associato appena la posizione riprende ad aggiornarsi.`;
  return `Mezzo fermo al capolinea da molto oltre l'orario della corsa che dichiara${i.trip ? ` (partenza delle ${esc(i.trip)})` : ''}: non viene associato a quella corsa, che è mostrata con le previsioni ACTV o con l'orario programmato. Torna associato appena riparte.`;
}
function showTrip(e) {
  const v = vehicles.find(x => x.id === e.v.id) || e.v;       // dati più freschi se il mezzo è ancora in elenco
  e.v = vehSnap(v); selVeh = v.id; render(); drawStops();
  pbadge.innerHTML = badge(v.line, v.color, v.src);
  setTitle(titleHtml(icon('next', 'sm'), v.headsign || 'Linea ' + v.line));
  psub.textContent = 'Caricamento dettagli…';
  pfollow.disabled = !v.id;
  keepInView = () => { const m = selVeh && markers.get(selVeh); return m ? m.m.getLatLng() : null; };
  if (!v.tripId) {
    const why = v.idle ? idleText(v.idle)
      : v.dup ? `La corsa di questo mezzo risulta assegnata anche al mezzo ${esc(v.dupWith)}: il sistema segue quello più coerente col percorso.` : 'Dati corsa non disponibili per questo mezzo.';
    plist.innerHTML = `<p class="muted pad">${why}</p>`;
    psub.textContent = ''; showRoutes([v.routeId], tripLayer); if (v.id) ensureVisible(L.latLng(v.lat, v.lon)); return;
  }
  e.drawn = false; plist.innerHTML = '<p class="muted pad">Caricamento…</p>';
  if (e.follow) { setFollow(true); const m = markers.get(selVeh); focusOn(m ? m.m.getLatLng() : L.latLng(v.lat, v.lon), Math.max(map.getZoom(), 15)); }
  else if (v.id && Number.isFinite(v.lat)) ensureVisible(L.latLng(v.lat, v.lon));
  loadTrip(); startPanelTimer();
}
async function loadTrip() {
  const e = current; if (!e || e.t !== 'trip' || !e.v.tripId) return;
  try {
    const query = e.planTrip ? `&mode=${e.planTrip.date ? 'sched' : 'live'}${e.planTrip.date ? `&date=${e.planTrip.date}&secs=${e.planTrip.secs}` : ''}`
      : `&mode=${mode}${schedQS()}`;
    const d = await api(`/api/trip?id=${encodeURIComponent(e.v.src + ':' + e.v.tripId)}${e.v.key ? '&veh=' + encodeURIComponent(e.v.key) : ''}${query}`);
    if (d.error) throw new Error(d.error);
    if (current !== e) return;
    lastTrip = d; renderTrip(!e.drawn); e.drawn = true; riuscito('trip');
  } catch (err) {
    if ((err.loading || (err.busy && !lastTrip)) && current === e && ritenta('trip', () => { if (current === e) loadTrip(); })) return;
    if (err.loading) err = new Error(NON_ORA);
    if (current === e && !(err.busy && lastTrip)) plist.innerHTML = `<p class="late pad">Dati non disponibili: ${esc(err.message)}</p>`; }
}
// tratto del percorso (corsa aperta da «Pianifica percorso»): posizioni di salita e discesa nell'elenco delle fermate, o null
function segRange(d) {
  const sg = current?.seg; if (!sg || !d?.stops?.length) return null;
  let i0 = sg.p?.[0] != null && d.stops[sg.p[0]]?.id === sg.a ? sg.p[0] : d.stops.findIndex(s => s.id === sg.a);
  if (i0 < 0) return null;
  let i1 = sg.p?.[1] != null && sg.p[1] > i0 && d.stops[sg.p[1]]?.id === sg.b ? sg.p[1] : d.stops.findIndex((s, i) => i > i0 && s.id === sg.b);
  if (i1 < 0) return null;
  return [i0, i1];
}
function tripHtml(d) {
  const k = colorInfo(d.trip.color, d.trip.line), seg = segRange(d), only = seg && !current.segAll;
  const lo = only ? seg[0] : 0, hi = only ? seg[1] : d.stops.length - 1;
  const rows = d.stops.map((s, i) => {
    if (i < lo || i > hi) return `<div class="st out" data-i="${i}" hidden></div>`;   // fuori dal tratto: resta nell'elenco (posizione del mezzo) ma non si vede
    let timeHtml = '', sub = '', cls = '';
    const unc = d.live && !d.ended && s.state !== 'passed' && !s.skipped && !!uncOf(d);   // dati del mezzo fermi: l'orario è solo l'ultima stima (come nel pannello fermata)
    if (unc && s.delay != null) {
      sub = 'Stima non aggiornata'; cls = 'unc';
      timeHtml = `<div class="tm-time-wrap">${Math.abs(s.delay) >= 1 ? `<span class="sched-crossed">${esc(s.sched)}</span>` : ''}<strong class="unc">~${esc(s.exp)}</strong></div>`;
    } else if (d.live && d.detected !== false && s.delay != null) {
      const di = delayInfo(s.delay); sub = di.txt; cls = di.cls;
      timeHtml = Math.abs(s.delay) >= 1
        ? `<div class="tm-time-wrap"><span class="sched-crossed">${esc(s.sched)}</span><strong class="${di.cls}">${esc(s.exp)}</strong></div>`
        : `<div class="tm-time-wrap"><strong class="${di.cls}">${esc(s.exp)}</strong></div>`;
    } else { sub = d.live ? 'Da orario' : ''; timeHtml = `<div class="tm-time-wrap"><strong>${esc(s.sched)}</strong></div>`; }
    const meta = s.skipped ? 'Fermata saltata' : unc && s.expMs ? (s.expMs > Date.now() + 30000 ? `Tra ${Math.max(1, Math.round((s.expMs - Date.now()) / 60000))} min` : 'Atteso') : (s.state === 'at' || s.state === 'next') ? etaText(s.phase, s.expMs, s.inMin, d.live && d.detected !== false) : (s.state === 'upcoming' ? (d.live && s.expMs ? `Tra ${Math.max(1, Math.round((s.expMs - Date.now()) / 60000))} min` : (s.inMin > 0 ? `Tra ${s.inMin} min` : '')) : '');
    const end = seg && (i === seg[0] || i === seg[1]) ? (i === seg[0] ? ' seg-on' : ' seg-off') : '';
    return `<div class="st ${s.state}${s.skipped ? ' cx' : ''}${i === lo ? ' first' : ''}${i === hi ? ' last' : ''}${end}" data-i="${i}" role="button" tabindex="0" title="Apri la fermata">`
      + `<div class="rail-col"><div class="rail-line"></div><span class="dot">${s.state === 'passed' ? icon('check') : ''}</span></div>`
      // stessa impaginazione del pannello fermata: a sinistra nome e stato (ritardo/anticipo), a destra orario e "tra N min"
      + `<div class="sn"><div class="nm">${esc(s.name)}${end ? `<span class="seg-tag">${i === seg[0] ? 'sali' : 'scendi'}</span>` : ''}${Avvisi.hasAlert(s.id) ? `<span class="dw" title="Avviso su questa fermata">${icon('warn', 'sm')}</span>` : ''}</div>`
      + `<div class="dn ${s.state === 'passed' ? '' : cls}"><span>${esc(s.skipped ? 'Fermata saltata' : sub)}</span></div></div>`
      + `<div class="tm">${timeHtml}<div class="in-min">${esc(s.skipped ? '' : meta)}</div></div></div>`;
  }).join('');
  const weak = lum(k.rail) > .8 || lum(k.rail) < .03;   // bianco o nero puro non si vedono su uno dei due temi: si usa il colore del testo
  const tog = seg ? `<button type="button" class="nlink seg-toggle">${icon(current.segAll ? 'route' : 'next', 'sm')}${current.segAll ? 'Solo il tuo tratto' : `Tutta la corsa (${d.stops.length} fermate)`}</button>` : '';
  const before = only && d.live && d.detected !== false && d.progress && d.progress.from < seg[0] ? `<p class="seg-note muted">${icon('info', 'sm')}Il mezzo è ${seg[0] - d.progress.from === 1 ? 'alla fermata precedente' : `a ${seg[0] - d.progress.from} fermate dalla tua`}</p>` : '';
  return before + `<div class="tl" style="--rc:${weak ? 'var(--fg)' : k.rail};--check-fg:${weak ? 'var(--bg)' : k.contrast}"><div class="trav"></div><div class="veh">${vehIcon(d.trip.src, d.trip.vehicle, '', d.trip.line)}</div>${rows}</div>` + tog;
}
// posiziona il mezzo sulla linea del tempo, fra le due fermate in cui si trova, con scorrimento fluido
function placeVehicle(d, first) {
  const tl = plist.querySelector('.tl'), veh = tl && tl.querySelector('.veh'), trav = tl && tl.querySelector('.trav');
  if (!tl || !veh || !trav) return;
  const rows = tl.querySelectorAll('.st'), a = rows[d.progress.from], b = rows[d.progress.from + 1];
  const vis = tl.querySelector('.st:not(.out)');
  if (!a || !vis || a.classList.contains('out') || (b && b.classList.contains('out') && d.progress.frac > 0)) { veh.style.display = 'none'; trav.style.display = 'none'; return; }
  veh.style.display = ''; trav.style.display = '';
  const tlRect = tl.getBoundingClientRect();
  const dotCenter = row => { const r = row.querySelector('.dot').getBoundingClientRect(); return { x: r.left - tlRect.left + r.width / 2, y: r.top - tlRect.top + r.height / 2 }; };
  const firstCenter = dotCenter(vis), ca = dotCenter(a).y, cb = b ? dotCenter(b).y : ca, y = ca + (cb - ca) * (b ? d.progress.frac : 0);
  veh.style.left = firstCenter.x + 'px'; trav.style.left = firstCenter.x + 'px'; trav.style.top = firstCenter.y + 'px';
  const from = !first && vehMemo.trip === current.v.tripId ? vehMemo.y : y;
  veh.style.transition = trav.style.transition = 'none';
  veh.style.top = from + 'px'; trav.style.height = Math.max(0, from - firstCenter.y) + 'px';
  void veh.offsetHeight;
  veh.style.transition = trav.style.transition = '';
  veh.style.top = y + 'px'; trav.style.height = Math.max(0, y - firstCenter.y) + 'px';
  vehMemo = { trip: current.v.tripId, y };
}
// ULTIMO RILEVAMENTO DEL MEZZO (v33.5, testo v33.12): da quanto tempo il mezzo ha trasmesso la sua posizione nel feed ACTV (vehicle.timestamp,
// l'ora del rilevamento GPS del mezzo: non quella del feed o della richiesta). «Posizione aggiornata 25 secondi fa» / «4 minuti fa», contato
// di nuovo ogni secondo finché il pannello è aperto e visibile; da 3 minuti (o se il server lo segna vecchio) «dato non recente»; oltre
// un'ora «più di un'ora fa». Mezzo che non trasmette l'ora: lo si dice. Dati da orario, simulati o «Programmato»: niente.
const panelVeh = d => (current?.t === 'trip' && (vehicles.find(x => x.id === current.v.id)
  || vehicles.find(c => c.src === d.trip.src && c.tripId === current.v.tripId && !c.co))) || null;
function vehUpdHtml(d) {
  if (mode !== 'live' || !d?.live || d.detected === false) return '';
  const v = panelVeh(d); if (!v || v.sim) return '';
  if (v.noTs || !Number.isFinite(v.ts)) return `<span class="vupd na" title="Il mezzo non trasmette l'ora della sua posizione">${icon('clock', 'sm')}<span>Ora della posizione non trasmessa dal mezzo</span></span>`;
  const r = etaPosizione(v.ts, Date.now(), v.old); if (!r) return '';
  return `<span class="vupd${r.vecchio ? ' old' : ''}" title="Ora dell'ultima posizione trasmessa dal mezzo: ${esc(hm(v.ts))}">${icon(r.vecchio ? 'warn' : 'live', 'sm')}<span>${esc(r.txt)}</span></span>`;
}
setInterval(() => {                                                   // «N secondi/minuti fa» resta vero anche senza nuovi dati
  if (document.hidden || !lastTrip || current?.t !== 'trip') return;
  const e = psub.querySelector('.vupd'), h = vehUpdHtml(lastTrip);
  if (e) { if (!h) e.remove(); else if (e.outerHTML !== h) e.outerHTML = h; } else if (h) psub.insertAdjacentHTML('beforeend', h);
}, 1000);
function renderTrip(first) {
  const d = lastTrip; if (!d || !current || current.t !== 'trip') return;
  if (!current.v.line) { current.v.line = d.trip.line; current.v.color = d.trip.color; current.v.headsign = d.trip.headsign; pbadge.innerHTML = badge(d.trip.line, d.trip.color, d.trip.src); }
  if (first) renderNotifyBar();
  let status = 'programmato';
  // stesse diciture del pannello fermata: in tempo reale «In orario / In ritardo di / In anticipo di», altrimenti «Da orario»
  if (d.live && d.ended) status = 'Corsa conclusa';
  else if (d.live && (d.detected === false || d.delayNow == null)) status = 'Da orario';
  else if (d.live && uncOf(d)) status = `<span class="unc" title="${esc(uncOf(d).long)}. Ultimo ritardo noto: ${esc(delayInfo(d.delayNow).long)}.">${esc(uncOf(d).txt)}</span>`;
  else if (d.live) status = `<span class="${delayInfo(d.delayNow).cls}" title="${esc(delayInfo(d.delayNow).long)}">${esc(delayInfo(d.delayNow).txt)}</span>`
    + (stillOf(d) ? ` <span class="unc">· ${esc(stillOf(d))}</span>` : '');
  setTitle(titleHtml(icon('next', 'sm'), d.trip.headsign || 'Linea ' + d.trip.line));
  const o = d.stops[0], seg = segRange(d);
  psub.innerHTML = (seg ? `il tuo tratto: ${esc(d.stops[seg[0]].name)} → ${esc(d.stops[seg[1]].name)}` : o ? `da ${esc(o.name)}${o.sched ? ', ' + esc(o.sched) : ''}` : '') + (d.note ? `<br>${esc(d.note)}` : '');
  // corsa verificata (assign.js): il mezzo trasmetteva un'altra corsa; lo si dice, in modo trasparente
  if (d.reassigned?.why === 'tu') psub.innerHTML +=   // turni.js ('turno'): il mezzo è già sulla corsa che fa davvero, nessuna nota
    `<span class="reassign">${icon('info', 'sm')} Corsa indicata dalle previsioni ACTV: la posizione del mezzo riportava la corsa delle ${esc(d.reassigned.from || '?')}.</span>`;
  psub.innerHTML += vehUpdHtml(d);
  // UNA riga: stato · mezzo (con "insieme a…", accorciato se serve) · velocità stimata (etichetta che non va mai a capo)
  const vtxt = vehName(d.trip.src, d.trip.vehicle || current.v.label) + (d.others?.length ? ` · insieme a ${d.others.join(', ')}` : '');
  const spd = d.live && d.detected !== false && !d.ended && !uncOf(d) && d.speedKmh != null ? `<span class="spd" title="Velocità stimata dalle posizioni GPS: il feed ACTV non trasmette la velocità reale" aria-label="velocità stimata circa ${+d.speedKmh} chilometri orari">≈ ${+d.speedKmh} km/h · stima</span>` : '';
  pstatus.innerHTML = d.live && d.detected === false ? 'Da orario' : `<span class="stx">${status}</span><span class="vn">· ${esc(vtxt)}</span>${spd}`;
  // avvisi del mezzo: quelli sulla sua linea e quelli che citano una sua fermata (se non riguardano solo altre linee)
  const key = Avvisi.keyOf(d.trip.src, d.trip.line), only = new Set([key]);
  const tal = [...Avvisi.forLines([{ s: d.trip.src, n: d.trip.line }]), ...Avvisi.forStops(d.stops.map(s => s.id)).filter(a => !a.lines?.length || a.lines.some(l => Avvisi.keyOf(l.s, l.n) === key))]
    .filter((a, i, l) => l.findIndex(b => b.id === a.id) === i);
  plist.innerHTML = Avvisi.strikeNoteHtml(Avvisi.strikeFor(Date.now(), Date.now() + 3 * 3600e3)) + tal.map(a => Avvisi.rowHtml(a, only)).join('') + (d.cancelled ? '<div class="banner">Corsa soppressa</div>' : '') + tripHtml(d)
    + (d.live && d.historyKnown ? '<p class="muted note-hist">Fermate passate: ultima stima.</p>' : '');
  placeVehicle(d, first);
  if (!first) return;
  // percorso della corsa e fermate sulla mappa (livello proprio: sparisce con la X)
  routeToken++; lineLayer.clearLayers(); tripLayer.clearLayers();
  drawLine(d.shape?.length ? d.shape : [], colorInfo(d.trip.color, d.trip.line), tripLayer, .95);
  if (!d.shape?.length) showRoutes([current.v.routeId], tripLayer);
  for (const s of (seg && !current.segAll ? d.stops.slice(seg[0], seg[1] + 1) : d.stops)) if (s.lat != null) L.circleMarker([s.lat, s.lon], { radius: 3.5, weight: 1.5, color: '#0f172a', fillColor: '#fff', fillOpacity: .9 }).bindTooltip(esc(s.name)).addTo(tripLayer);
  const veh = plist.querySelector('.veh'), row = veh && veh.style.display !== 'none' ? veh : seg && !current.segAll ? plist.querySelector('.st.seg-on') : plist.querySelector('.st.at:not(.out), .st.next:not(.out)');
  if (row) row.scrollIntoView({ block: 'center' });
}

// ---------------------------------------------------------------------------------------------------------------------
// INSEGUIMENTO (pulsante accanto alla X del pannello del mezzo)
// ---------------------------------------------------------------------------------------------------------------------
let followAfter = 0;
function setFollow(on) {
  follow = !!on && !!selVeh;
  pfollow.setAttribute('aria-pressed', String(follow));
  pfollow.setAttribute('aria-label', follow ? 'Smetti di seguire il mezzo' : 'Segui il mezzo'); pfollow.title = follow ? 'Smetti di seguire il mezzo' : 'Segui il mezzo';
  if (follow) { followAfter = Date.now() + 900; locator.release(); }   // il tempo del volo iniziale; inseguire un mezzo ferma l'inseguimento della mia posizione
}
pfollow.onclick = () => {
  setFollow(!follow);
  if (follow) { const m = markers.get(selVeh); if (m) focusOn(m.m.getLatLng(), Math.max(map.getZoom(), 15)); }
};
map.on('dragstart', () => setFollow(false));                     // l'utente sposta la mappa a mano: l'inseguimento si ferma

// ---------------------------------------------------------------------------------------------------------------------
// POSIZIONE DELL'UTENTE, FILTRI, MODALITÀ
// ---------------------------------------------------------------------------------------------------------------------
// POSIZIONE E FERMATE VICINE. La lettura del GPS sta in locate.js (permessi, stati del pulsante); qui si disegna il punto e si cercano le fermate vicine.
let me = null, meAcc = null, meLL = null, nearAt = 0, nearLL = null;
const locator = createLocator({
  button: $('locate'),
  notify: toast,
  centerOn: (ll, z) => focusOn(L.latLng(ll), Math.max(map.getZoom(), z || 16)),
  onState: () => {},
  onFix: f => {
    if (!f) { me?.remove(); meAcc?.remove(); me = meAcc = meLL = null; nearAt = 0; updateNear(); return; }
    meLL = L.latLng(f.lat, f.lng);
    if (!me) {
      meAcc = L.circle(meLL, { radius: Math.max(f.accuracy, 5), color: '#0284c7', weight: 1, fillColor: '#0284c7', fillOpacity: .12, interactive: false }).addTo(map);
      me = L.circleMarker(meLL, { radius: 7, color: '#fff', weight: 2.5, fillColor: '#0284c7', fillOpacity: 1, interactive: false }).addTo(map);
    } else { me.setLatLng(meLL); meAcc.setLatLng(meLL); meAcc.setRadius(Math.max(f.accuracy, 5)); }
    if (f.follow) focusOn(meLL, map.getZoom());                     // solo nello stato «segue»
    // le fermate vicine si ricalcolano se ti sei spostato di almeno 8 m o dopo 10 s (il GPS dà una lettura al secondo)
    Plan.onPosition(meLL);                                            // «La mia posizione» chiesta dal percorso
    const now = Date.now();
    if (!nearLL || now - nearAt > 10000 || mDist(nearLL.lat, nearLL.lng, f.lat, f.lng) >= 8) { nearAt = now; nearLL = meLL; updateNear(); }
    if (nearOnFix && stops.length) { nearOnFix = false; const k = $('nearchip').dataset.k; if (!$('nearchip').hidden && k !== 'note') $('nearchip').click(); }
  }
});
// l'utente fa altro con la mappa: finisce l'inseguimento della posizione (il punto resta)
map.on('dragstart', () => locator.release());
// FERMATE VICINE: una piccola pillola accanto allo stato in alto a sinistra, che si apre con un tocco. Nessun elemento fisso in più sulla mappa.
// Entro NEAR_M si elencano tutte le fermate; se non ce n'è nessuna, la pillola dice quanto dista la più vicina (così c'è sempre una risposta).
const NEAR_M = 250, NEAR_FAR_M = 3000;
let nearList = [], nearFar = null;
function nearbyStops() {
  nearFar = null; if (!meLL) return [];
  const by = new Map();
  for (const s of stops) {
    if (!active.has(s[4])) continue;
    const d = mDist(meLL.lat, meLL.lng, +s[2], +s[3]); if (d > NEAR_FAR_M) continue;
    const z = zoneOf.get(s[0]), key = z ? 'z:' + z.key : 's:' + s[0], o = by.get(key);
    if (!o || d < o.d) by.set(key, { d, zone: z || null, stop: s });
  }
  const all = [...by.values()].sort((x, y) => x.d - y.d), near = all.filter(n => n.d <= NEAR_M);
  if (!near.length && all.length) nearFar = all[0];
  return near;
}
const nm = n => (n.zone ? n.zone.name : n.stop[1]), nsrc = n => (n.zone ? n.zone.src : n.stop[4]), rnd = d => (d < 100 ? Math.round(d / 5) * 5 : Math.round(d / 10) * 10);
function setNearNote(txt) { const chip = $('nearchip'); chip.hidden = false; chip.innerHTML = `${icon('pin', 'sm')}<span>${esc(txt)}</span>`; chip.dataset.k = 'note'; chip.setAttribute('aria-label', txt); }
function updateNear() {
  const chip = $('nearchip'); nearList = nearbyStops(); chip.dataset.k = '';
  if (!meLL) { chip.hidden = true; chip.innerHTML = ''; return; }
  if (!stops.length) { setNearNote('Cerco le fermate vicine…'); return; }
  if (nearList.length) {
    const n = nearList[0];
    chip.hidden = false;
    chip.innerHTML = `${srcIcon(nsrc(n), 'sm')}<span>${esc(nm(n))} · ${rnd(n.d)} m</span>${nearList.length > 1 ? `<span class="more">+${nearList.length - 1}</span>` : ''}`;
    chip.setAttribute('aria-label', nearList.length > 1 ? `Fermate vicine: ${nearList.length}, la più vicina è ${nm(n)}` : `Fermata vicina: ${nm(n)}, a circa ${Math.round(n.d)} metri`);
  } else if (nearFar) {
    chip.hidden = false; chip.dataset.k = 'far';
    chip.innerHTML = `${srcIcon(nsrc(nearFar), 'sm')}<span>Nessuna fermata entro ${NEAR_M} m · più vicina: ${esc(nm(nearFar))}, ${rnd(nearFar.d)} m</span>`;
    chip.setAttribute('aria-label', `Nessuna fermata entro ${NEAR_M} metri. La più vicina è ${nm(nearFar)}, a circa ${Math.round(nearFar.d)} metri`);
  } else setNearNote('Nessuna fermata vicina ai servizi attivi');
}
const openNear = n => { if (n.zone) { openFromMap({ t: 'zone', key: n.zone.key, pick: '*' }); focusOn(L.latLng(n.zone.center), 17); } else { openFromMap(entryForStop(n.stop[0], n.stop[1], n.stop[4])); focusOn(L.latLng(+n.stop[2], +n.stop[3]), 17); } };
$('nearchip').onclick = e => {
  e.stopPropagation();
  const k = $('nearchip').dataset.k;
  if (k === 'note') return;
  if (k === 'far') { openNear(nearFar); return; }
  if (nearList.length === 1) { openNear(nearList[0]); return; }
  setSearch(true);                                                        // più fermate: si riusa l'elenco della ricerca
  resultsEl.innerHTML = `<div class="search-category">Vicino a te (entro ${NEAR_M} m)</div>` + nearList.map((n, i) =>
    `<div class="search-item" role="option" tabindex="0" data-type="near" data-k="${i}">${srcIcon(nsrc(n))} <span>${esc(nm(n))}</span><span class="muted">${rnd(n.d)} m</span></div>`).join('');
  resultsEl.classList.add('active');
};

document.querySelectorAll('input[name=mode]').forEach(el => el.addEventListener('change', () => {
  mode = el.value; vehicles = [];
  const sched = mode === 'sched';
  document.body.classList.toggle('sched-mode', sched);
  streamSync();
  if (sched) applyTime(+range.value, true); else { stopPlay(); load(); }
  render(); renderDepartures();
  if (current?.t === 'trip' && current.v.tripId) loadTrip();
  if (current && current.t !== 'trip') loadDepartures();
}));
document.querySelectorAll('input[name=src]').forEach(el => el.addEventListener('change', () => {
  if (el.checked) active.add(el.value); else active.delete(el.value);
  if (!active.size) { active.add(el.value); el.checked = true; }
  vehicles = vehicles.filter(v => active.has(v.src));
  streamSync(); render(); drawStops(); load(); updateNear();
}));

// AGGIORNAMENTO A SPINTA (flusso SSE /api/stream?d=1): il server manda subito, nello stesso collegamento compresso, solo ciò che è
// cambiato nei mezzi (posizioni, corse…) e lo stato del feed. Niente richieste ripetute dell'elenco intero.
//   · mappa: si ridisegna al massimo una volta al secondo;
//   · pannello aperto: si ricarica quando il feed porta dati nuovi (al massimo ogni 8 s) e comunque ogni 20 s; i «tra N min» contano da soli;
//   · app in secondo piano o modalità Programmato: il collegamento si chiude (niente radio accesa per nulla) e si riapre al ritorno;
//   · collegamento muto da 15 s: si riapre; se succede di continuo (proxy che trattiene i dati compressi) si passa al flusso non compresso;
//   · browser senza EventSource: richiesta completa ogni 5 s, solo con l'app in primo piano.
const fleet = new Map();                                               // id -> mezzo, come lo ha il server per i servizi scelti
let es = null, esUrl = '', esPlain = false, lastMsgAt = 0, mutes = 0, renderTimer = null, lastRender = 0;
let lastPushAt = 0, lastPanelAt = 0;
const streamLive = () => !!es && es.readyState !== 2;
// TRATTO DI LINEA DEI MEZZI (v.path): serve solo a zoom ≥ 14, dove il movimento lungo la linea si vede; sotto (e con «risparmio dati»
// attivo) il flusso arriva senza (&p=0), circa un terzo di byte in meno. Cambio deciso 1,5 s dopo la fine dello zoom (niente riaperture a raffica).
const wantPath = () => !navigator.connection?.saveData && map.getZoom() >= 14;
let pathOn = wantPath(), pathT = null;
map.on('zoomend', () => { clearTimeout(pathT); pathT = setTimeout(() => { const w = wantPath(); if (w !== pathOn) { pathOn = w; streamSync(); } }, 1500); });
// collegamento rifiutato o caduto più volte di fila: si riprova dopo 5, 10, 20, 40, 60 s (mai a raffica contro un server occupato)
let esFails = 0, esNext = 0;
function streamSync() {
  const url = mode === 'live' && !document.hidden && typeof EventSource !== 'undefined'
    ? `/api/stream?d=1&src=${encodeURIComponent(keyOf())}${esPlain ? '&z=0' : ''}${pathOn ? '' : '&p=0'}` : '';
  if (url && url === esUrl && streamLive()) return;
  if (es) { es.close(); es = null; }
  esUrl = url; if (!url) return;
  try { es = new EventSource(url); lastMsgAt = Date.now(); es.onmessage = onStream; } catch { es = null; esUrl = ''; }
}
function applyFleet(msg) {
  if (msg.t === 'f' && Array.isArray(msg.v)) { fleet.clear(); for (const v of msg.v) if (v && typeof v.id === 'string') fleet.set(v.id, v); return true; }
  if (msg.t !== 'd') return false;
  for (const d of Array.isArray(msg.s) ? msg.s : []) {
    if (!d || typeof d.id !== 'string') continue;
    const { n, x, ...rest } = d;
    if (n || !fleet.has(d.id)) { fleet.set(d.id, rest); continue; }
    const o = { ...fleet.get(d.id), ...rest }; if (Array.isArray(x)) for (const k of x) delete o[k];
    fleet.set(d.id, o);
  }
  for (const id of Array.isArray(msg.d) ? msg.d : []) fleet.delete(id);
  return true;
}
function onStream(e) {
  lastMsgAt = Date.now(); mutes = 0; esFails = 0;
  let msg; try { msg = JSON.parse(e.data); } catch { return; }
  if (!msg || typeof msg !== 'object') return;
  const changed = mode === 'live' && applyFleet(msg);
  if (changed) {
    if (!renderTimer) renderTimer = setTimeout(() => {                  // mappa: al massimo un ridisegno al secondo
      renderTimer = null; lastRender = Date.now();
      if (mode === 'live') { vehicles = [...fleet.values()]; render(); if (msg.m) showStatus(msg.m, 'live'); }
    }, Math.max(0, 1000 - (Date.now() - lastRender)));
  } else if (msg.m && mode === 'live') showStatus(msg.m, 'live');
  if (msg.t === 'f') Notify.restoreAll();                              // flusso ricollegato (anche dopo un riavvio del server): avvisi attivi ripresentati
  onPush(msg.t === 'd' || msg.t === 'f');
}
function onPush(changed) {
  lastPushAt = Date.now();
  if (document.hidden || mode !== 'live') return;
  const since = Date.now() - lastPanelAt;
  if ((changed && since >= 8000) || since >= 20000) { lastPanelAt = Date.now(); refreshPanel(); }
}
streamSync();
document.addEventListener('visibilitychange', () => {
  streamSync();
  if (document.hidden) return;
  lastPushAt = Date.now();
  OrariOggi.prepara();                                                 // nuovo giorno o sera: orari di oggi/domani per l'uso senza rete
  if (mode === 'live') { if (!streamLive()) load(); refreshPanel(); lastPanelAt = Date.now(); }
});
setInterval(() => {                                                    // controllo del collegamento (solo app in primo piano, tempo reale)
  if (document.hidden || mode !== 'live') return;
  if (es && (es.readyState === 2 || Date.now() - lastMsgAt > 15000)) {
    if (es.readyState !== 2 && ++mutes >= 2) esPlain = true;           // muto più volte di fila: flusso senza compressione
    es.close(); es = null; esUrl = '';
    esFails++; esNext = Date.now() + Math.min(60000, 5000 * 2 ** Math.max(0, esFails - 2));   // i primi due tentativi subito
  }
  if (!es && Date.now() >= esNext) streamSync();
  if (!streamLive()) load();                                           // nessun flusso: richiesta completa
}, 5000);

// ---------------------------------------------------------------------------------------------------------------------
// TEMA · FINESTRE · TASTIERA
// ---------------------------------------------------------------------------------------------------------------------
const root = document.documentElement, themeBtn = $('theme-btn');
const narrow = () => matchMedia('(max-width: 759px)').matches;   // sotto questa larghezza le finestre sono mutuamente esclusive (non si sovrappongono)
function applyTheme(t, save) {
  root.dataset.theme = t; themeBtn.setAttribute('aria-pressed', String(t === 'dark'));
  const m = document.querySelector('meta[name=theme-color]'); if (m) m.content = t === 'dark' ? '#121a28' : '#ffffff';
  if (save) { try { localStorage.setItem('theme', t); } catch { /* navigazione privata */ } }
}
themeBtn.setAttribute('aria-pressed', String(root.dataset.theme === 'dark'));
themeBtn.onclick = () => applyTheme(root.dataset.theme === 'dark' ? 'light' : 'dark', true);
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', e => {      // finché l'utente non sceglie, si segue il sistema
  try { if (localStorage.getItem('theme')) return; } catch { /* ignora */ }
  applyTheme(e.matches ? 'dark' : 'light');
});
// dal pannello della marea (triangolo accanto a una marea oltre le soglie del piano ACTV) all'avviso di acqua alta
window.addEventListener('tpl:water-alert', () => { Tide.close(); Livelli.close(); const id = Avvisi.waterAlertId(); Avvisi.openAlert(id); });
const hideAttr = Info.init(() => { Tide.close(); Livelli.close(); Avvisi.close(); Favs.close(); if (narrow() && !panel.hidden) closePanel(); collapseSearch(); });
map.on('movestart', hideAttr); map.on('zoomstart', hideAttr); map.on('click', hideAttr);
Tide.init(() => { Livelli.close(); Avvisi.close(); Info.close(); Favs.close(); if (narrow() && !panel.hidden) closePanel(); collapseSearch(); });
Livelli.init({ map, toast, beforeOpen: () => { Tide.close(); Avvisi.close(); Info.close(); Favs.close(); if (narrow() && !panel.hidden) closePanel(); collapseSearch(); } });   // filtri dei mezzi e livelli dell'acqua alta
Avvisi.init(() => { Tide.close(); Livelli.close(); Info.close(); Favs.close(); if (narrow() && !panel.hidden) closePanel(); collapseSearch(); }, () => { drawStops(); if (current && current.t !== 'trip') renderDepartures(); else if (current?.t === 'trip' && lastTrip) renderTrip(false); strikeUpdate(); });   // quando arrivano avvisi nuovi (anche sciopero: scheda e pulsante) si aggiornano mappa e pannello fermata
Pwa.init(); Sistema.init(); Scorri.watch(plist, pname, chipsArea, $('favs-body'), $('search-results'), $('pstatus'));

// ---------------------------------------------------------------------------------------------------------------------
// PREFERITI (stella nel pannello fermata; elenco nella ricerca vuota). Restano nel dispositivo anche dopo gli aggiornamenti dell'app.
// ---------------------------------------------------------------------------------------------------------------------
const favName = e => (e.t === 'zone' ? zones.get(e.key)?.name : e.name) || 'Fermata', favSrc = e => (e.t === 'zone' ? zones.get(e.key)?.src : e.src);
const favEntry = e => (e.t === 'zone' ? { t: 'zone', key: e.key } : { t: 'stop', id: e.id });
function updateFav() {
  if (!current || current.t === 'trip') return;
  if (current.t === 'plan') updateShare(current);
  if (current.t === 'plan') {                                         // percorso preferito: la stella c'è quando partenza e arrivo sono scelti
    pfav.hidden = !Plan.canSave(); if (pfav.hidden) return;
    const on = Plan.isSaved(), lab = on ? 'Togli il percorso dai preferiti' : 'Salva il percorso nei preferiti';
    pfav.setAttribute('aria-pressed', String(on)); pfav.setAttribute('aria-label', lab); pfav.title = lab; return;
  }
  const on = Fav.has(favEntry(current)), lab = on ? 'Togli dai preferiti' : 'Aggiungi ai preferiti';
  pfav.setAttribute('aria-pressed', String(on)); pfav.setAttribute('aria-label', lab); pfav.title = lab;
}
pfav.onclick = () => {
  if (!current || current.t === 'trip') return;
  if (current.t === 'plan') {
    const r = Plan.toggleSaved(); if (r === undefined) return; updateFav();
    toast(r === null ? 'Impossibile salvare: la memoria del browser non è disponibile (navigazione privata?).' : r ? 'Percorso salvato: lo trovi nella stella in basso a destra (scheda Percorsi), dove puoi anche dargli un nome.' : 'Percorso tolto dai preferiti.', 4500);
    Favs.refresh();
    return;
  }
  const r = Fav.toggle(favEntry(current), favName(current), favSrc(current)); updateFav();
  toast(r === null ? 'Impossibile salvare: la memoria del browser non è disponibile (navigazione privata?).' : r ? 'Aggiunta ai preferiti: la trovi nella stella in basso a destra.' : 'Tolta dai preferiti.', 3500);
  Favs.refresh();
};
// ricerca vuota: solo il campo (i preferiti stanno nel loro pannello, stella in basso a destra: qui sarebbero un elenco in più da scorrere)
function emptySearch() { resultsEl.innerHTML = ''; resultsEl.classList.remove('active'); }
// PANNELLO PREFERITI (stella in basso a destra): fermate e percorsi, con modifica e copia di sicurezza (favs.js)
const openSavedRoute = k => { const r = Fav.routeByKey(k); if (r) { collapseSearch(); Tide.close(); Livelli.close(); Avvisi.close(); Info.close(); openFromMap({ t: 'plan', opts: { from: { ...r.from }, to: { ...r.to } } }); } };
Favs.init(() => { Tide.close(); Livelli.close(); Avvisi.close(); Info.close(); if (narrow() && !panel.hidden) closePanel(); collapseSearch(); },
  { openStop: k => openFav(k), openRoute: openSavedRoute, toast, changed: () => { updateFav(); } });
function openFav(k) {
  if (k.startsWith('zone:')) { const z = zones.get(k.slice(5)); if (z) { openFromMap({ t: 'zone', key: z.key, pick: '*' }); focusOn(L.latLng(z.center), 16); return; } }
  else { const id = k.slice(5), s = stopById.get(aliasOf.get(id) || id); if (s) { openFromMap(entryForStop(s[0], s[1], s[4])); focusOn(L.latLng(+s[2], +s[3]), 16); return; } }
  toast('Questa fermata non è negli orari in uso adesso (resta nei preferiti).', 5000);
}

// ---------------------------------------------------------------------------------------------------------------------
// AVVISO DI ARRIVO (campanella nel pannello della corsa aperta da una fermata). Si attiva solo su richiesta; vedi notify.js.
// ---------------------------------------------------------------------------------------------------------------------
let notifyPick = false;
function stopLabel(id) {
  const z = zoneOf.get(id), s = stopById.get(aliasOf.get(id) || id);
  return z ? `${z.name} ${z.letterOf.get(id) || ''}`.trim() : (s ? s[1] : id);
}
const tripKey = e => `${e.v.src}:${e.v.tripId}`;
const curWatch = () => (current?.t === 'trip' && current.stop ? Notify.find(tripKey(current), current.stop) : null);
function updateBell() {
  if (!current || current.t !== 'trip' || !current.stop) return;
  const w = curWatch(), lab = w ? `Avviso attivo: ${w.lead} min prima dell'arrivo a ${w.stopName}. Tocca per disattivarlo` : `Avvisami dell'arrivo a ${current.stopName}`;
  pnotify.setAttribute('aria-pressed', String(!!w)); pnotify.setAttribute('aria-label', lab); pnotify.title = lab;
}
function renderNotifyBar() {
  if (!current || current.t !== 'trip' || !current.stop) { return; }
  const w = curWatch();
  if (w) chipsArea.innerHTML = `<div class="nbar on"><span>${icon('bell', 'sm')}Ti avviso <b>${esc(String(w.lead))} min</b> prima dell'arrivo a <b>${esc(w.stopName)}</b>${w.mode === 'poll' ? ' (con l\'app aperta)' : ''}</span><button type="button" class="nlink" data-nstop>Disattiva</button></div>`;
  else if (notifyPick) chipsArea.innerHTML = `<div class="nbar"><span>${icon('bell', 'sm')}Avvisami prima dell'arrivo a <b>${esc(current.stopName)}</b>:</span>`
    + `<div class="chips">${[2, 5, 10, 15].map(m => `<button type="button" class="chip all" data-lead="${m}">${m} min</button>`).join('')}<button type="button" class="nlink" data-ncancel>Annulla</button></div></div>`;
  else chipsArea.innerHTML = '';
}
async function onNotifyBar(e) {
  if (e.target.closest('[data-ncancel]')) { notifyPick = false; renderNotifyBar(); return; }
  if (e.target.closest('[data-nstop]')) { const w = curWatch(); if (w) { await Notify.stopWatch(w); toast('Avviso disattivato.', 2500); } renderNotifyBar(); updateBell(); return; }
  const b = e.target.closest('[data-lead]'); if (!b || !current?.stop) return;
  const e0 = current; b.disabled = true;
  try {
    const r = await Notify.start({ trip: tripKey(e0), stop: e0.stop, stopName: e0.stopName, lead: +b.dataset.lead, line: e0.v.line, headsign: e0.v.headsign, style: styleOf(e0.v.line, e0.v.color, e0.v.src) });
    if (!r.ok) toast(r.msg, 10000); else toast(r.note || `Avviso attivo: ${b.dataset.lead} min prima dell'arrivo. Riceverai la notifica anche ad app chiusa.`, r.note ? 9000 : 4500);
  } catch (err) { toast('Avviso non attivato: ' + err.message, 6000); }
  if (current === e0) { notifyPick = false; renderNotifyBar(); updateBell(); }
}
pnotify.onclick = async () => {
  if (!current?.stop) return;
  const w = curWatch();
  if (w) { await Notify.stopWatch(w); toast('Avviso disattivato.', 2500); notifyPick = false; }
  else notifyPick = !notifyPick;
  renderNotifyBar(); updateBell();
};
async function onRowBell(e) {
  if (e.target.closest('[data-ncancel]')) { rowPick = null; renderDepartures(); return; }
  const lb = e.target.closest('[data-lead]');
  if (lb && rowPick) {
    const x = lastDeps?.departures.find(d => `${d.src}:${d.tripId}` === rowPick.trip && d.stop === rowPick.stop); if (!x) { rowPick = null; renderDepartures(); return; }
    lb.disabled = true;
    try {
      const r = await Notify.start({ trip: rowPick.trip, stop: x.stop, stopName: stopLabel(x.stop), lead: +lb.dataset.lead, line: x.line, headsign: x.headsign, style: styleOf(x.line, x.color, x.src) });
      toast(r.ok ? (r.note || `Ti avviso ${lb.dataset.lead} min prima dell'arrivo della linea ${x.line} delle ${x.sched}, anche ad app chiusa.`) : r.msg, r.ok && !r.note ? 4500 : 9000);
    } catch (err) { toast('Avviso non attivato: ' + err.message, 6000); }
    rowPick = null; renderDepartures(); return;
  }
  const row = e.target.closest('.dep'); if (!row) return;
  const trip = `${row.dataset.src}:${row.dataset.trip}`, stop = row.dataset.stop, w = Notify.find(trip, stop);
  if (w) { await Notify.stopWatch(w); toast('Avviso disattivato.', 2500); rowPick = null; }
  else rowPick = rowPick && rowPick.trip === trip && rowPick.stop === stop ? null : { trip, stop };
  renderDepartures();
}
Notify.init(() => { Info.updateWatchButton(); if (Info.isOpen()) Info.renderWatches(); if (current?.t === 'trip') { renderNotifyBar(); updateBell(); } else if (current) renderDepartures(); },
  m => toast(`${m.title}: ${m.body}`, m.silent ? 4000 : 9000));
// apertura da una notifica: /?trip=src:id&stop=src:id (anche con l'app già aperta, tramite il service worker)
function openFromUrl(href) {
  let u; try { u = new URL(href, location.href); } catch { return; }
  if (u.searchParams.get('apri') === 'viaggio') { openJourney(); return; }   // notifica del viaggio guidato: schermata «In viaggio»
  const t = u.searchParams.get('trip'), st = u.searchParams.get('stop'); if (!t || !st) return;
  const k = t.indexOf(':'), src = t.slice(0, k), tripId = t.slice(k + 1); if (!src || !tripId) return;
  const v = vehicles.find(c => c.src === src && c.tripId === tripId && !c.co) || { id: null, src, tripId, routeId: null, line: '', headsign: '', color: null };
  openFromMap({ t: 'trip', v: vehSnap(v), follow: !!v.id, stop: st, stopName: stopLabel(st) });
  Nav.replaceUrl('/');
}
navigator.serviceWorker?.addEventListener('message', ev => {
  if (ev.data?.type === 'tpl-open') openFromUrl(ev.data.url);
  else if (ev.data?.type === 'tpl-watch-ended') Notify.ended(ev.data.id);
  else if (ev.data?.type === 'tpl-push' && ev.data.msg) { const m = ev.data.msg; toast(`${m.title}: ${m.body}`, m.silent ? 4000 : 9000); }
});
if (new URLSearchParams(location.search).has('trip')) setTimeout(() => openFromUrl(location.href), 1200);   // dopo il primo caricamento dei mezzi

// INDIETRO: tasto Esc, tasto o gesto «indietro» del telefono (nav.js). Chiude il livello più in alto: scelta sul mappa, informazioni,
// preferiti, avvisi, marea, ricerca, pagine del pianificatore, pannello precedente (fermata ↔ corsa), infine il pannello.
// ---------------------------------------------------------------------------------------------------------------------
// SCIOPERO (v33.3): scheda all'accesso (una volta per comunicato, o dopo 6 ore), pulsante «Sciopero» sopra «Percorso» per tutta la finestra
// (da 8 ore prima alle 05:00 del giorno dopo), note nei pannelli. Dati da /api/avvisi (nessuna richiesta in più).
// ---------------------------------------------------------------------------------------------------------------------
const strikeBtn = $('sciopero-btn'), strikeCard = $('sciopero'), strikeBg = $('sciopero-bg');
let strikeCur = null;
const strikeIsOpen = () => !strikeCard.hidden;
function strikeOpen(a = Avvisi.strikeNow()) {
  if (!a) return;
  strikeCur = a;
  $('sciopero-title').innerHTML = `<svg class="ic" aria-hidden="true"><use href="/icons/sprite.svg#i-strike"/></svg>${esc(Avvisi.strikeTitle(a))}`;
  $('sciopero-body').innerHTML = Avvisi.strikeCardHtml(a);
  strikeBg.hidden = false; strikeCard.hidden = false; strikeBtn.setAttribute('aria-expanded', 'true');
  $('sciopero-ok').focus({ preventScroll: true });
}
function strikeClose() {
  if (strikeCard.hidden) return;
  if (strikeCur) Avvisi.strikeSeen(strikeCur);                    // letta: non si ripropone da sola (salvo comunicato nuovo o dopo 6 ore)
  const inside = strikeCard.contains(document.activeElement);
  strikeCard.hidden = true; strikeBg.hidden = true; strikeBtn.setAttribute('aria-expanded', 'false');
  if (inside && !strikeBtn.hidden && !strikeBtn.classList.contains('off')) strikeBtn.focus();
}
// posizione: sopra «Percorso», larga almeno quanto lui; se «Percorso» non si vede (pannello aperto sul telefono, tastiera, scelta sulla mappa)
// non si vede neanche «Sciopero»: così non copre mai pannelli, crediti, barra in basso o tastiera
function strikeLayout() {
  if (strikeBtn.hidden) return;
  const pb = $('plan-btn'), cs = getComputedStyle(pb), vis = cs.display !== 'none' && cs.visibility !== 'hidden' && pb.offsetParent !== null && !document.documentElement.classList.contains('kbd');
  strikeBtn.classList.toggle('off', !vis); if (!vis) return;
  const w = $('wrap').getBoundingClientRect(), r = pb.getBoundingClientRect(), gap = 10;
  strikeBtn.style.left = Math.round(r.left - w.left) + 'px';
  strikeBtn.style.bottom = Math.round(w.bottom - r.top + gap) + 'px';
  strikeBtn.style.minWidth = Math.round(r.width) + 'px'; strikeBtn.style.minHeight = Math.round(r.height) + 'px';
}
function strikeUpdate() {
  const a = Avvisi.strikeNow();
  strikeBtn.hidden = !a; strikeLayout();
  if (!a) { if (strikeIsOpen()) { strikeCard.hidden = true; strikeBg.hidden = true; } return; }
  if (strikeIsOpen()) { if (strikeCur?.id === a.id) $('sciopero-body').innerHTML = Avvisi.strikeCardHtml(a); return; }
  if (!document.hidden && !Guida.active() && Avvisi.strikeShouldOpen(a)) strikeOpen(a);
}
strikeBtn.onclick = () => (strikeIsOpen() ? strikeClose() : strikeOpen());
$('sciopero-close').onclick = strikeClose; $('sciopero-ok').onclick = strikeClose; strikeBg.onclick = strikeClose;
document.addEventListener('click', e => { if (e.target.closest?.('[data-sciopero]')) { e.preventDefault(); strikeOpen(); } });
strikeCard.addEventListener('keydown', e => {                       // il fuoco resta nella scheda (Tab e Maiusc+Tab girano)
  if (e.key !== 'Tab') return;
  const f = [...strikeCard.querySelectorAll('a[href],button:not([disabled])')]; if (!f.length) return;
  if (e.shiftKey && document.activeElement === f[0]) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && document.activeElement === f[f.length - 1]) { e.preventDefault(); f[0].focus(); }
});
setInterval(() => { if (!document.hidden) strikeUpdate(); }, 60000);
window.addEventListener('resize', strikeLayout);
const closeCard = (isOpen, close, id, btnId) => { if (!isOpen()) return false; const inside = $(id).contains(document.activeElement); close(); if (inside) $(btnId).focus(); return true; };
function backOne() {
  if (Guida.active()) return;
  if (strikeIsOpen()) { strikeClose(); return; }
  if (Plan.isPicking()) { Plan.pick(null); setPlanPick(false); return; }
  if (closeCard(Info.isOpen, Info.close, 'info', 'info-btn') || closeCard(Favs.isOpen, Favs.close, 'favs', 'favs-btn')
    || closeCard(Avvisi.isOpen, Avvisi.close, 'avvisi', 'avvisi-btn') || closeCard(Tide.isOpen, Tide.close, 'tide', 'tide-btn')) return;
  { const id = Livelli.isOpen(); if (id) { const inside = $(id).contains(document.activeElement), b = Livelli.close(id); if (inside && b) $(b).focus(); return; } }
  if (searchOpen()) { setSearch(false); searchToggleBtn.focus(); return; }
  if (panel.hidden) return;
  if (current?.t === 'plan' && Plan.back()) return;
  if (navStack.length) goBack(); else closePanel();
}
const levels = () => (Plan.isPicking() ? 1 : 0) + [strikeIsOpen(), Info.isOpen(), Favs.isOpen(), Avvisi.isOpen(), Tide.isOpen(), !!Livelli.isOpen(), searchOpen()].filter(Boolean).length
  + (panel.hidden ? 0 : 1 + navStack.length + (current?.t === 'plan' ? Plan.depth() : 0));
Nav.init({ levels, back: backOne, hint: () => toast('Premi di nuovo «indietro» per uscire dall\'app', 2500) });
{ // ogni livello che si apre o si chiude (anche da un modulo: marea, avvisi, informazioni, preferiti) aggiorna la cronologia
  const mo = new MutationObserver(() => Nav.sync());
  for (const id of ['panel', 'tide', 'avvisi', 'info', 'favs', 'mezzi', 'livelli', 'sciopero']) mo.observe($(id), { attributes: true, attributeFilter: ['hidden'] });
  mo.observe(searchContainer, { attributes: true, attributeFilter: ['class'] });
  mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  // «Sciopero» segue «Percorso»: pannelli, tastiera, crediti ridotti, viaggio in corso
  const lo = new MutationObserver(() => requestAnimationFrame(strikeLayout));
  lo.observe(document.body, { attributes: true, attributeFilter: ['class'] }); lo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  const pb = $('plan-btn');                                          // (planBtn è dichiarato più sotto)
  lo.observe(pb, { attributes: true, attributeFilter: ['class', 'style', 'hidden'], childList: true, subtree: true, characterData: true });
  lo.observe($('panel'), { attributes: true, attributeFilter: ['hidden'] });
  new ResizeObserver(() => strikeLayout()).observe(pb); pb.addEventListener('transitionend', strikeLayout);
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') backOne();
  else if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.dep.go,.grp,.st,.search-item')) { e.preventDefault(); e.target.click(); }   // righe cliccabili anche da tastiera
});

// ---------------------------------------------------------------------------------------------------------------------
// PIANIFICA PERCORSO (percorso.js): pulsante sopra la ricerca; il percorso vive nel pannello come fermate e corse (con «indietro»)
// ---------------------------------------------------------------------------------------------------------------------
const planBtn = $('plan-btn');
// «Scegli sulla mappa»: il pannello si fa da parte finché non si tocca un punto (Esc o un tocco sull'avviso annullano)
function setPlanPick(on, msg) {
  document.body.classList.toggle('plan-picking', !!on);
  if (on) { collapseSearch(); toast(msg + ' · tocca qui per annullare', 60000); $('toast').onclick = () => { $('toast').hidden = true; Plan.pick(null); setPlanPick(false); }; }
  else { $('toast').hidden = true; $('toast').onclick = () => { $('toast').hidden = true; }; }
}
// inquadra i punti nella parte di mappa non coperta da pannelli e controlli
// Inquadra i punti nella zona libera. Per un percorso conta vederlo tutto: anche se lo spazio sopra il foglio del pannello è poco
// (telefono piccolo, soluzioni aperte) si usa quello (min 64 px) invece di ignorare il pannello e finire sotto di esso.
function fitFree(pts) {
  if (!pts.length) return;
  const box = freeBox(64), size = map.getSize(), b = L.latLngBounds(pts), pad = Math.max(10, Math.min(28, box.w / 10, box.h / 8));
  map.fitBounds(b, { paddingTopLeft: L.point(box.l + pad, box.t + pad), paddingBottomRight: L.point(size.x - box.r + pad, size.y - box.b + pad), maxZoom: 17, animate: true });
}
Plan.init({
  chips: chipsArea, plist, pbadge, pname, psub, pstatus, layer: planLayer, drawLine, stopById, stopLabel,
  allStops: () => stops, me: () => meLL, meFix: () => locator.state !== 'off' ? locator.last : null, isOpen: () => current?.t === 'plan' && !panel.hidden,
  map, toast, styleOf: (l, c, s) => styleOf(l, c, s), locate: () => { if (!meLL) locator.start(); }, setPick: (on, msg) => setPlanPick(on, msg), fit: fitFree, favChanged: () => { updateFav(); Favs.refresh(); },
  changed: () => { planLayout(); render(); Nav.sync(); },                // pagine del pianificatore, soluzione mostrata: livelli, mezzi e impaginazione
  openTrip: (t, planned) => {
    const future = t.giornoServizio > localDate().replace(/-/g, '');
    const date = planned || future ? t.giornoServizio : null;
    const [h, m] = String(t.da.sched).split(':').map(Number);
    const planTrip = { date: /^\d{8}$/.test(date || '') ? date : null, secs: h * 3600 + m * 60 };
    const v = (!planned && !future && vehicles.find(c => c.src === t.src && c.tripId === t.tripId && (!t.veh || c.key === t.veh) && !c.co))
      || { id: null, src: t.src, tripId: t.tripId, routeId: null, line: t.line, label: t.vehicle, headsign: t.headsign, color: t.color };
    openFromPanel({ t: 'trip', v: vehSnap(v), follow: !!v.id, planTrip, stop: t.da.id, stopName: stopLabel(t.da.id), seg: { a: t.da.id, b: t.a.id, p: t.pos || null } });
  }
});
function openPlan() {
  collapseSearch(); Tide.close(); Livelli.close(); Avvisi.close(); Info.close(); Favs.close();
  // dal pannello di una fermata: si parte da lì
  const from = current && (current.t === 'stop' || current.t === 'zone') ? (current.t === 'zone' ? { kind: 'zone', key: current.key, label: zones.get(current.key)?.name, src: zones.get(current.key)?.src, lat: zones.get(current.key)?.center[0], lon: zones.get(current.key)?.center[1] }
    : { kind: 'stop', id: current.id, label: current.name, src: current.src, lat: +(stopById.get(current.id)?.[2] ?? NaN), lon: +(stopById.get(current.id)?.[3] ?? NaN) }) : null;
  if (from) openFromPanel({ t: 'plan', opts: { from } }); else openFromMap({ t: 'plan', opts: {} });   // dalla fermata: «indietro» la riapre
}
function openJourney() {
  if (!Viaggio.active()) { openPlan(); return; }
  collapseSearch(); Tide.close(); Livelli.close(); Avvisi.close(); Info.close(); Favs.close();
  if (current?.t === 'plan' && !panel.hidden) Plan.show({ viaggio: true }); else openFromMap({ t: 'plan', opts: { viaggio: true } });
}
planBtn.onclick = e => {
  e.stopPropagation();
  if (Viaggio.active() && current?.t !== 'plan') { openJourney(); return; }
  if (current?.t === 'plan') closePanel(); else openPlan();
};
// VIAGGIO IN CORSO: il pulsante «Percorso» diventa «In viaggio» con l'indicazione del momento (aggiornata ogni 15 s, solo con l'app davanti)
const planBtnHtml = planBtn.innerHTML;
let planBtnTxt = null;
function updatePlanBtn() {
  const j = Viaggio.active(), txt = j ? Viaggio.shortText() : null;
  if (txt === planBtnTxt) return; planBtnTxt = txt;
  planBtn.classList.toggle('vg-on', !!j);
  if (j) {
    planBtn.innerHTML = `<svg class="ic" aria-hidden="true"><use href="/icons/sprite.svg#i-live"/></svg><span><small>In viaggio</small>${esc(txt)}</span>`;
    planBtn.setAttribute('aria-label', `In viaggio: ${txt}. Apri le indicazioni`); planBtn.title = 'In viaggio';
  } else { planBtn.innerHTML = planBtnHtml; planBtn.removeAttribute('aria-label'); planBtn.title = 'Pianifica percorso'; }
}
Viaggio.onChange(updatePlanBtn); updatePlanBtn();
pplan.onclick = () => openPlan();

// ---------------------------------------------------------------------------------------------------------------------
// LINK CONDIVISIBILI (v23) e SCORCIATOIE dall'icona dell'app
//   ?fermata=nav:5013 · ?zona=<chiave della zona> · ?corsa=nav:<corsa> · ?da=<punto>&a=<punto> (f:fermata, z:zona, p:lat,lon) · ?apri=percorso|vicine|preferiti
// Ogni valore si usa solo per cercare nei dati già caricati (fermate, zone) o come parametro validato di /api/trip: mai come HTML.
// «La mia posizione» non entra mai in un link. Dopo l'apertura l'indirizzo torna pulito (un ricaricamento non riapre il link).
// ---------------------------------------------------------------------------------------------------------------------
const LINK_ID = /^(nav|aut):[A-Za-z0-9_.:|\-]{1,128}$/;
function shareUrl(e) {
  const u = new URL('/', location.origin);
  if (e.t === 'stop') u.searchParams.set('fermata', e.id);
  else if (e.t === 'zone') u.searchParams.set('zona', e.key);
  else if (e.t === 'trip' && e.v?.tripId) u.searchParams.set('corsa', `${e.v.src}:${e.v.tripId}`);
  else if (e.t === 'plan') { const c = Plan.shareCodes(); if (!c.a) return null; for (const [k, v] of Object.entries(c)) if (v) u.searchParams.set(k, v); }   // con una proposta aperta: la proposta (sol, fam, rotte, arr)
  else return null;
  return u.toString();
}
const shareTitle = e => (e.t === 'zone' ? zones.get(e.key)?.name : e.t === 'stop' ? e.name : e.t === 'trip' ? `Linea ${e.v.line}${e.v.headsign ? ' per ' + e.v.headsign : ''}` : Plan.shareCodes().sol ? 'Proposta di viaggio' : 'Percorso') || 'Venezia TPL live';
function updateShare(e) { pshare.hidden = !e || !shareUrl(e); }
pshare.onclick = async () => {
  if (!current) return;
  const url = shareUrl(current); if (!url) return;
  const title = shareTitle(current);
  try { if (navigator.share) { await navigator.share({ title, text: title + ' — Venezia TPL live', url }); return; } }
  catch (err) { if (err?.name === 'AbortError') return; }                 // condivisione annullata dall'utente
  try { await navigator.clipboard.writeText(url); toast('Link copiato: incollalo dove vuoi.', 3500); }
  catch { toast('Link: ' + url, 12000); }
};
let linkDone = false;
function openLink() {
  if (linkDone) return; linkDone = true;
  const P = new URLSearchParams(location.search), get = k => { const v = P.get(k); return v && v.length <= (k === 'fam' || k === 'sol' ? 400 : 200) ? v : null; };
  const clean = () => Nav.replaceUrl(location.pathname);
  const keys = ['fermata', 'zona', 'corsa', 'da', 'a', 'apri'];   // (con da/a anche quando, ora, data) if (!keys.some(k => P.has(k))) return;
  clean();
  const fermata = get('fermata'), zona = get('zona'), corsa = get('corsa'), apri = get('apri');
  if (fermata && LINK_ID.test(fermata)) { const s = stopById.get(aliasOf.get(fermata) || fermata); if (s) { openFromMap(entryForStop(s[0], s[1], s[4])); focusOn(L.latLng(+s[2], +s[3]), 16); } else toast('Questa fermata non è negli orari in uso adesso.', 5000); return; }
  if (zona) { const z = zones.get(zona); if (z) { openFromMap({ t: 'zone', key: z.key, pick: '*' }); focusOn(L.latLng(z.center), 16); } else toast('Fermata non trovata negli orari in uso adesso.', 5000); return; }
  if (corsa && LINK_ID.test(corsa)) { openTripLink(corsa); return; }
  if (P.has('a') || P.has('da')) {
    const ep = c => {
      if (!c) return null;
      if (c.startsWith('f:') && LINK_ID.test(c.slice(2))) { const s = stopById.get(aliasOf.get(c.slice(2)) || c.slice(2)); return s ? { kind: 'stop', id: s[0], label: s[1], src: s[4], lat: +s[2], lon: +s[3] } : null; }
      if (c.startsWith('z:')) { const z = zones.get(c.slice(2)); return z ? { kind: 'zone', key: z.key, label: z.name, src: z.src, lat: z.center[0], lon: z.center[1] } : null; }
      const m = /^p:(-?\d{1,2}\.\d{1,6}),(-?\d{1,3}\.\d{1,6})$/.exec(c);
      if (m) { const lat = +m[1], lon = +m[2]; if (lat > 44.8 && lat < 46 && lon > 11.5 && lon < 13) return { kind: 'point', label: 'Punto sulla mappa', lat, lon }; }
      return null;
    };
    const from = ep(get('da')), to = ep(get('a'));
    // orario del link (se c'è): «quando» partenza|arrivo, «ora» HHMM, «data» AAAAMMGG (se è passata o non ha orari si usa il giorno più vicino)
    const q = get('quando'), hm = /^([01]\d|2[0-3])([0-5]\d)$/.exec(get('ora') || ''), dd = /^(\d{4})(\d{2})(\d{2})$/.exec(get('data') || '');
    const when = (q === 'partenza' || q === 'arrivo') && hm ? { quando: q, ora: `${hm[1]}:${hm[2]}`, data: dd ? `${dd[1]}-${dd[2]}-${dd[3]}` : null } : {};
    const want = Viaggio.parseWant(get);                          // link di una proposta precisa (v33.2): si riapre il suo dettaglio, o si spiega perché no
    if (want) Object.assign(when, { want });
    if (to || from) { collapseSearch(); openFromMap({ t: 'plan', opts: { ...(from ? { from } : {}), ...(to ? { to } : {}), ...when } }); }
    else toast('Il percorso del link non è più valido.', 5000);
    return;
  }
  if (apri === 'viaggio') openJourney();
  else if (apri === 'percorso') openPlan();
  else if (apri === 'preferiti') Favs.open();
  else if (apri === 'vicine') { nearOnFix = true; locator.start(); }
}
// corsa da un link: la si chiede al server (linea, destinazione) e si apre come dal pannello di una fermata; il mezzo si segue se c'è
async function openTripLink(full) {
  try {
    const d = await api(`/api/trip?id=${encodeURIComponent(full)}&mode=live`); if (d.error || !d.trip) throw new Error(d.error || 'corsa');
    const src = full.slice(0, 3), tripId = full.slice(4);
    const v = vehicles.find(c => c.src === src && c.tripId === tripId && !c.co) || { id: null, src, tripId, routeId: d.trip.routeId ? `${src}:${d.trip.routeId}` : null, line: d.trip.line, color: d.trip.color, label: d.trip.vehicle || null, headsign: d.trip.headsign };
    openFromMap({ t: 'trip', v: vehSnap(v), follow: !!v.id });
  } catch { toast('Questa corsa non è più disponibile.', 5000); }
}
// GUIDA: alla prima apertura, con la mappa pronta e nient'altro aperto. Se l'utente sta già facendo altro (es. ha aperto un link)
// la guida della mappa aspetta la prossima apertura; quella del pannello parte alla prima fermata aperta.
let guidePanelWait = null;
function guideBoot(tries = 0) {
  if (Guida.active()) return;
  if (!panel.hidden || searchOpen() || Info.isOpen() || !$('tide').hidden || !$('avvisi').hidden) return;
  if (!document.querySelector('.bus-marker') && tries < 10) { setTimeout(() => guideBoot(tries + 1), 1000); return; }
  Guida.boot();
}
// DIMENSIONE DEL TESTO (Informazioni): 1 / 1,15 / 1,3 di tutta l'interfaccia; la mappa ricalcola le sue misure
{
  const box = document.querySelector('.ip-ts'), get = () => { try { return localStorage.getItem('tpl.testo') || '1'; } catch { return '1'; } };
  const mark = v => box?.querySelectorAll('[data-ts]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.ts === v)));
  mark(get());
  box?.addEventListener('click', e => {
    const b = e.target.closest('[data-ts]'); if (!b) return;
    const v = b.dataset.ts; try { localStorage.setItem('tpl.testo', v); } catch { /* solo per questa apertura */ }
    if (v === '1') document.documentElement.style.removeProperty('--ts'); else document.documentElement.style.setProperty('--ts', v);
    mark(v);
    setTimeout(() => {                                                       // misure nuove: mappa, testi che scorrono, righe delle fermate successive
      map.invalidateSize(); window.dispatchEvent(new Event('resize')); Scorri.tutto();
      if (current && (current.t === 'stop' || current.t === 'zone')) renderDepartures();
    }, 60);
  });
}
// SCHERMO INTERO (Informazioni, schermo.js): scelta reversibile, solo dove il sistema lo permette
{
  const box = $('ip-fs'), note = $('ip-fs-note');
  const r = Schermo.init({ onChange: () => { mark(); map.invalidateSize(); } });
  const mark = () => box.querySelectorAll('[data-fs]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.fs === (Schermo.wanted() ? '1' : '0'))));
  if (r.supported) {
    box.hidden = false; mark();
    note.textContent = 'Nasconde le barre del sistema (ora, batteria, tasti o barra dei gesti). Per rivederle scorri dal bordo dello schermo; «indietro» le fa ricomparire, e al tocco successivo l\'app torna a schermo intero.';
    note.hidden = false;
    box.addEventListener('click', e => { const b = e.target.closest('[data-fs]'); if (b) { Schermo.set(b.dataset.fs === '1'); mark(); } });
  } else if (r.iPhone) { note.textContent = 'Su iPhone il sistema non permette alle app web di nascondere la barra in alto e la barra dei gesti: l\'app usa già tutto lo schermo disponibile.'; note.hidden = false; }
}
$('info-guide').addEventListener('click', () => { Info.close(); setTimeout(() => { if (!Guida.active()) Guida.restart(); }, 300); });
let nearOnFix = false;                                                  // scorciatoia «Fermate vicine»: alla prima posizione si apre l'elenco

// ---------------------------------------------------------------------------------------------------------------------
// AVVIO
// ---------------------------------------------------------------------------------------------------------------------
$('tl-time').textContent = fmtSecs(+range.value); syncPlay(); setFollow(false); drawStops(); updateClock(); load();

// PERSISTENZA: con preferiti o avvisi salvati si chiede al browser di non cancellare da solo la memoria del sito quando lo spazio scarseggia
if (Fav.all().length || Fav.allRoutes().length || Notify.all().length || Viaggio.savedList().length || Viaggio.active()) { try { navigator.storage?.persist?.(); } catch { /* facoltativo */ } }
