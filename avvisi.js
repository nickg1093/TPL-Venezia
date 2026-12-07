// AVVISI DI INFOMOBILITÀ — raccolta automatica da due fonti pubbliche e collegamento a linee e fermate.
//   1) ACTV, notizie del sito ufficiale:  https://actv.avmspa.it/it/rss-news.xml  (RSS; per ogni notizia nuova si legge anche la pagina, dove stanno linee, fermate e periodi)
//   2) Canale Telegram ufficiale «AVM/Actv Venezia»:  https://t.me/s/muoversivenezia  (anteprima web pubblica, non serve né l'app né un account)
// Per ogni avviso si ricavano: validità (da/a), linee citate (solo quelle che esistono nel GTFS) e fermate citate (per nome, solo corrispondenze esatte).
// Tutto è automatico: aggiornamento periodico, un errore di rete non cancella l'ultimo elenco, nessun avviso scaduto resta in elenco.
// SICUREZZA: si scaricano solo i due siti sopra (HTTPS, timeout, dimensione massima); il testo viene ripulito dal codice HTML e il client lo mostra come testo semplice;
// i link usciti da qui sono sempre dei domini ACTV/Telegram.
const crypto = require('crypto');
const cal = require('./calendar');
const archivio = require('./avvisi-archivio');
const aiv = require('./avvisi-ai');   // solo validazione: il server non chiama mai il modello
const fog = require('./avvisi-nebbia');
const meteo = require('./meteo');

const SRC = {
  rss: 'https://actv.avmspa.it/it/rss-news.xml',
  tg: 'https://t.me/s/muoversivenezia', tgBase: 'https://t.me/muoversivenezia/',
};
const OK_HOSTS = new Set(['actv.avmspa.it', 'avm.avmspa.it', 't.me', 'telegram.me']);
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36', 'Accept-Language': 'it-IT,it;q=0.9' };
const MAX_BYTES = 2e6, DAY = 864e5;
const RSS_EVERY = 10 * 60e3, TG_EVERY = 5 * 60e3, STALE_AFTER = 45 * 60e3, ARCHIVE_EVERY = 15 * 60e3;
const UNDATED_TG_MS = 6 * 3600e3, UNDATED_RSS_MS = 3 * DAY, OPEN_ENDED_MS = 7 * DAY, KEEP_EXPIRED_MS = 0;
const UPCOMING_MS = 3 * DAY;     // avvisi che iniziano entro 3 giorni sono "in arrivo"

// ---------------------------------------------------------------------------------------------------------------------
// TESTO
// ---------------------------------------------------------------------------------------------------------------------
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', egrave: 'è', eacute: 'é', agrave: 'à', ograve: 'ò', ugrave: 'ù', igrave: 'ì', laquo: '«', raquo: '»', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', deg: '°' };
const decode = s => String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ' '; }
  return ENT[e.toLowerCase()] ?? m;
});
// HTML -> testo semplice (a capo per <br> e paragrafi); niente tag, niente script
function toText(html) {
  const strip = h => decode(String(h)
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, '\n').replace(/<[^>]*>/g, ' '));
  let t = strip(html); for (let i = 0; i < 2 && /<\/?[a-z][^>]*>/i.test(t); i++) t = strip(t);   // testi codificati due volte (&lt;img…&gt;)
  return t.replace(/\bLingua\s+Undefined\b/gi, ' ')
    .replace(/[ \t ]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
const noAccents = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '');
const norm = s => noAccents(String(s).toLowerCase()).replace(/[^a-z0-9]+/g, ' ').trim();

// link ammessi: https verso i soli domini ACTV / Telegram
function safeUrl(u) {
  try { const x = new URL(String(u).trim()); return x.protocol === 'https:' && OK_HOSTS.has(x.hostname) ? x.href : null; } catch { return null; }
}

// ---------------------------------------------------------------------------------------------------------------------
// VALIDITÀ: date in italiano nel testo ("sabato 31 ottobre 2026 dalle 9.30 alle 16.30", "dal 28 ottobre al 3 novembre", "da lunedì 2 novembre", "1-2 novembre")
// ---------------------------------------------------------------------------------------------------------------------
const MONTHS = { gen: 1, feb: 2, mar: 3, apr: 4, mag: 5, giu: 6, lug: 7, ago: 8, set: 9, ott: 10, nov: 11, dic: 12 };
const MON_RE = '(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)';
// mezzanotte (ora di Venezia) di una data, in ms UTC: si prova con +1 e +2 ore di scarto (ora solare / legale) e si controlla con calendar.romeParts
function romeMs(y, m, d, secs = 0) {
  const ymd = `${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`;
  for (const off of [1, 2]) {
    const ms = Date.UTC(y, m - 1, d) + secs * 1000 - off * 3600e3, p = cal.romeParts(ms);
    if (p.ymd === ymd && p.secs === secs % 86400) return ms;
  }
  return Date.UTC(y, m - 1, d) + secs * 1000 - 3600e3;
}
const secsOf = (h, m) => (+h * 3600 + +m * 60);

// Date nel testo con posizione, ruolo ("from"/"to") e orari vicini.
//   "dal 28 ottobre al 3 novembre", "1-2 novembre", "da lunedì 2 novembre", "fino al 5 novembre", "oggi", "domani",
//   "sabato 31 ottobre, dalle 9.30 alle 16.30", "dalle ore 8.30 di venerdì 30 ottobre", "fino alle 6 di lunedì 2 novembre"
const WD = '(?:lunedi|martedi|mercoledi|giovedi|venerdi|sabato|domenica)';
const TM = '(\\d{1,2})(?:[.:](\\d{2}))?';
const tsec = (h, m) => { h = +h; m = +(m || 0); return h >= 0 && h <= 24 && m < 60 ? Math.min(86399, h * 3600 + m * 60) : null; };
// prima di un nome di luogo: via, viale, piazza, corso…, oppure un codice di linea («9E 27 Ottobre», «linea 4 Novembre»: capolinea o strada)
const PLACE_WORD = /\b(?:via|viale|v\.le|piazza|p\.za|piazzale|p\.le|corso|c\.so|largo|calle|campo|fondamenta|riva|rotatoria|ponte|stazione|scuola|istituto|parco)\s+$/i;
const PLACE_CODE = /(?:\b[A-Z]{0,3}\d{1,3}[A-Z]{1,2}|\b[Ll]inea\s+[A-Z0-9.]{1,6})\s+$/;     // maiuscole vere: «9E 27 Ottobre», non «il 2a»
const DATE_CUE = new RegExp(`(?:\\b(?:dal|dall'|al|il|di|del|entro|fino|sino|da|a partire|a decorrere|giorno|giorni|tra|fra|e|ed|oggi|domani|${WD.slice(3, -1)})|[\\u{1F4C5}\\u{1F4C6}\\u{1F5D3}:,(])\\s*$`, 'u');
// date contenute nei nomi delle fermate del GTFS («27 ottobre», «25 aprile»): calcolate una volta per contesto
const DS = new WeakMap();
function dateStops(ctx) {
  if (!ctx?.byName) return new Set();
  let set = DS.get(ctx.byName); if (set) return set; set = new Set();
  const re = new RegExp(`\\b(\\d{1,2}) ${MON_RE}\\b`);
  for (const k of ctx.byName.keys()) { const m = re.exec(k); if (m) set.add(`${m[1]} ${m[2]}`); }
  DS.set(ctx.byName, set); return set;
}
function findDates(text, pubMs, ctx = null) {
  const t = noAccents(text.toLowerCase()), out = [], pubY = +cal.romeYmd(pubMs).slice(0, 4);
  const push = (d, mon, y, idx, end, extra = {}) => {
    const m = typeof mon === 'number' ? mon : MONTHS[mon.slice(0, 3)]; d = +d; if (!m || d < 1 || d > 31) return;
    let yy = y ? +y : pubY;
    if (!y && romeMs(yy, m, d) < pubMs - 90 * DAY) yy++;           // senza anno: la prima occorrenza nel futuro prossimo
    out.push({ y: yy, m, d, idx, end, ...extra });
  };
  // NOMI DI LUOGO CHE SEMBRANO DATE (registrazione avvisi del 6/11/2026: «linea 9E 27 Ottobre – Altinia» letto come «dal 9 al 27 ottobre»):
  // una data preceduta da una via/piazza o da un codice di linea, o seguita da un trattino di percorso («27 Ottobre – Altinia»), è un luogo.
  const place = (at, end) => {
    const b = text.slice(Math.max(0, at - 24), at), d = text.slice(at, end);
    if (PLACE_WORD.test(b) || PLACE_CODE.test(b)) return true;
    // nome di fermata che contiene una data («27 Ottobre D4», «Mira 25 Aprile», «Boscochiaro 4 Novembre»): mese con la maiuscola, senza anno,
    // non introdotto da una parola di data («dal», «il», «sabato», «📆»…). «sabato 25 Aprile» resta una data.
    return !/\d{4}/.test(d) && /\d\s+[A-ZÀ-Ý]/.test(d) && !DATE_CUE.test(noAccents(b.toLowerCase())) && dateStops(ctx).has(norm(d));
  };
  // elenchi e intervalli compatti "10, 11 e 12 novembre" / "1-2 novembre [2026]" / "1 e 2 novembre" / "dal 2 al 4 gennaio": dal primo all'ultimo giorno.
  // I numeri devono essere parole a sé: in «9E 27 ottobre» la E del codice di linea non è la congiunzione «e».
  const used = [];
  for (const r of t.matchAll(new RegExp(`(?<![\\w.,/])(\\d{1,2})((?:\\s*,\\s*(?:${WD}\\s+)?\\d{1,2})*)\\s*(?:-|–|—|\\s+e\\s+|\\s+al\\s+|\\s+ed\\s+)\\s*(?:${WD}\\s+)?(\\d{1,2})\\s+${MON_RE}(?:\\s+(\\d{4}))?(?![\\w])`, 'g'))) {
    const end = r.index + r[0].length; if (place(r.index, end)) { used.push([r.index, end]); continue; }
    // ELENCO di giorni non consecutivi («mercoledì 18 e 25 novembre», «7, 14 e 21 dicembre»): giorni separati, non un periodo continuo
    const nums = [r[1], ...(r[2].match(/\d{1,2}/g) || []), r[3]].map(Number), elenco = /\s(?:e|ed)\s/.test(r[0].slice(r[1].length)) || /,/.test(r[2]);
    if (elenco && !/[-–—]|\sal\s/.test(r[0]) && nums.some((n, k) => k && n !== nums[k - 1] + 1)) {
      nums.forEach((n, k) => push(String(n), r[4], r[5], r.index + k, end, { lista: true })); used.push([r.index, end]); continue;
    }
    // «giovedì 19 e venerdì 20 novembre, dalle 08:00 alle 17:00 di entrambi i giorni»: giorni consecutivi in elenco (e/virgola, non «-» né «al»).
    // Si ricorda il gruppo: con una fascia oraria giornaliera parseValidity ne fa giorni separati, senza fascia resta un periodo continuo.
    const grp = elenco && !/[-–—]|\sal\s/.test(r[0]) && nums.length <= 10 ? nums : undefined;
    push(r[1], r[4], r[5], r.index, end, { pair: 'from', grp }); push(r[3], r[4], r[5], r.index + 1, end, { pair: 'to', grp }); used.push([r.index, end]);
  }
  for (const r of t.matchAll(new RegExp(`(?<![\\w.,/])(\\d{1,2})\\s*(?:°|º)?\\s+${MON_RE}(?:\\s+(\\d{4}))?(?![\\w])`, 'g'))) {
    if (used.some(([a, b]) => r.index >= a && r.index < b)) continue;
    if (place(r.index, r.index + r[0].length)) continue;
    push(r[1], r[2], r[3], r.index, r.index + r[0].length);
  }
  // GIORNO SENZA MESE (archivio del 19-24/10/2026: «dalle 8.30 … di lunedì 19 e dalle 8.30 … di martedì 20 ottobre», «dal pomeriggio di oggi sabato
  // 24 ottobre a lunedì 26»): con il nome del giorno davanti è una data; il mese è il primo citato dopo (stessa frase) o, se non c'è, l'ultimo prima.
  if (out.length) for (const r of t.matchAll(new RegExp(`\\b${WD}\\s+(\\d{1,2})(?![\\d.:,]?\\d)(?!\\s*(?:°|º)?\\s*${MON_RE})`, 'g'))) {
    const at = r.index + r[0].length - r[1].length;
    if (used.some(([a, b]) => at >= a && at < b) || out.some(d => d.idx === at)) continue;
    const after = t.slice(at, at + 140).split(/[.;\n](?:\s|$)/)[0], am = new RegExp(`\\b\\d{1,2}\\s+${MON_RE}(?:\\s+(\\d{4}))?`).exec(after);
    const prev = out.filter(d => d.idx < at && at - d.idx < 200).pop();
    if (am) push(r[1], am[1], am[2], at, r.index + r[0].length);
    else if (prev) push(r[1], prev.m, String(prev.y), at, r.index + r[0].length);
  }
  // giorni relativi alla pubblicazione: solo se il testo non ha date esplicite (altrimenti "oggi 30 ottobre" la conterebbe due volte)
  if (!out.length) for (const r of t.matchAll(/\b(oggi|stamattina|stamane|stasera|stanotte|questa (?:mattina|sera|notte)|domani|domattina|dopodomani)\b/g)) {
    const add = r[1] === 'dopodomani' ? 2 : /domani|domattina/.test(r[1]) ? 1 : 0, p = cal.romeYmd(pubMs), dt = new Date(Date.UTC(+p.slice(0, 4), +p.slice(4, 6) - 1, +p.slice(6, 8) + add));
    push(dt.getUTCDate(), dt.getUTCMonth() + 1, String(dt.getUTCFullYear()), r.index, r.index + r[0].length, { rel: true });
  }
  out.sort((a, b) => a.idx - b.idx);
  for (const dt of out) {                                         // ruolo e orari vicini
    const before = t.slice(Math.max(0, dt.idx - 48), dt.idx), after = t.slice(dt.end, dt.end + 64);
    let m;
    if ((m = /\b(?:dalle|dall'|a partire dalle)\s*(?:ore\s*)?(\d{1,2})(?:[.:](\d{2}))?\s*(?:(?:fino|sino)\s+)?(?:a fine servizi?|al termine (?:dei servizi|del servizio|della giornata))\s*(?:di|del|della)\s*(?:(?:lunedi|martedi|mercoledi|giovedi|venerdi|sabato|domenica)\s*)?$/.exec(before))) { dt.s = tsec(m[1], m[2]); dt.role = 'from'; }  // «dalle 08:00 a fine servizi di sabato 28»: inizia sabato, non alla pubblicazione
    else if ((m = new RegExp(`(?:\\bdalle|\\bdall'|a partire dalle)\\s*(?:ore\\s*)?${TM}\\s*(?:alle|-|–|fino alle|sino alle)\\s*(?:ore\\s*)?${TM}\\s*(?:di|del|della|dello)\\s*(?:${WD}\\s*)?$`).exec(before))) { dt.s = tsec(m[1], m[2]); dt.e = tsec(m[3], m[4]); }   // "dalle 6.30 alle 22.30 di domenica 8 novembre": fascia di quel giorno
    else if ((m = new RegExp(`\\b(?:fino alle|sino alle|alle)\\s*(?:ore\\s*)?${TM}\\s*(?:di|del|della|dello)\\s*(?:${WD}\\s*)?$`).exec(before))) { dt.e = tsec(m[1], m[2]); dt.role = 'to'; }   // "fino alle 6 di lunedì 2 novembre"
    else if ((m = new RegExp(`(?:\\bdalle|\\bdall'|a partire dalle|\\bore)\\s*(?:ore\\s*)?${TM}\\s*(?:di|del|della|dello)?\\s*(?:${WD}\\s*)?$`).exec(before))) dt.s = tsec(m[1], m[2]);   // "dalle ore 8.30 di venerdì 30 ottobre"
    if ((m = new RegExp(`^\\s*(?:\\d{4})?\\s*,?\\s*(?:\\(?${WD}\\)?\\s*,?\\s*)?(?:dalle ore|dalle|a partire dalle|dall'|alle ore|ore|alle)\\s*(?:ore\\s*)?${TM}(?:\\s*(?:alle|-|–|fino alle)\\s*(?:ore\\s*)?${TM})?`).exec(after))) {
      if (dt.s == null) dt.s = tsec(m[1], m[2]); if (m[3] != null) dt.e = tsec(m[3], m[4]);
    } else if ((m = new RegExp(`^\\s*(?:\\d{4})?\\s*,?\\s*(?:fino|sino) alle\\s*(?:ore\\s*)?${TM}`).exec(after))) dt.e = tsec(m[1], m[2]);
    if (!dt.role) dt.role = dt.pair || (new RegExp(`(?:\\bal|\\ba(?=\\s+${WD})|\\bfino al|\\bsino al|\\bentro il|\\bfino a|\\bentro|\\b(?:fino|sino) a(?:l(?:la)?)? (?:termine|fine) (?:dei servizi|del servizio|della giornata|servizi?o?)(?: di| del)?|\\ba fine servizi?o?(?: di| del)?)\\s+(?:${WD}\\s+)?$`).test(before) ? 'to' : 'from');   // anche "fino al termine dei servizi di sabato 30 novembre", «sino a fine servizi di lunedì 23 novembre"
    dt.dal = new RegExp(`(?:\\bdal|\\bda|a partire dal|a partire da|a decorrere dal)\\s+(?:inizio servizi[oa]? (?:di\\s+)?)?(?:${WD}\\s+)?$`).test(before);
  }
  return out;
}

// -> { from, to, open, dated, untilEnd } in ms.
//  · senza date: dalla pubblicazione (o dall'orario indicato oggi), durata breve per Telegram (2 h per guasti/ritardi, 6 h altrimenti), media per il sito;
//  · "dal X" senza fine e "fino a nuova comunicazione": vale a lungo (open);  "fino al termine della manifestazione": fino a fine giornata (untilEnd);
//  · più fasce orarie nello stesso giorno (es. sciopero con fasce garantite): giornata intera.
// Fasce notturne: il termine appartiene al giorno civile successivo.
// Con un elenco o una ricorrenza esplicita, non si riempiono i vuoti tra le fasce.
function overnightValidity(text, pubMs, ctx, dates, slots) {
  if (slots.length !== 1 || !dates.length) return null;
  const s = tsec(slots[0][1], slots[0][2]), e = tsec(slots[0][3], slots[0][4]);
  if (s == null || e == null || e >= s) return null;
  const normalized = noAccents(text.toLowerCase());
  const repeated = /\b(?:giorn[oi]\s+successiv[oaie]|ogni\s+(?:notte|sera|giorno)|ciascun[oa]?\s+giorno|giornalier\w*|tutte le notti)\b/.test(normalized);
  const except = /\b(?:ad eccezione di|a eccezione di|eccetto|tranne|esclus[oi])\s+(?:i giorni\s+)?([^\n.;]+)/.exec(normalized);
  const primary = except ? findDates(text.slice(0, except.index), pubMs, ctx) : dates;
  if (!primary.length) return null;
  // La fascia deve descrivere il periodo, non un'istruzione accessoria più
  // avanti nel testo (es. pagamento della sosta al Park Candiani).
  const slot = slots[0], start = slot.index, end = start + slot[0].length;
  const near = primary.some(d => {
    const gap = d.end <= start ? text.slice(d.end, start) : d.idx >= end ? text.slice(end, d.idx) : '';
    return gap.length <= 96 && !/[.!?](?:\s|$)|\n\s*\n/.test(gap);
  });
  if (!near) return null;
  const num = d => Date.UTC(d.y, d.m - 1, d.d) / DAY;
  const expand = ds => [...new Set(ds.flatMap(d => d.grp ? d.grp.map(n => Date.UTC(d.y, d.m - 1, n) / DAY) : [num(d)]))].sort((a, b) => a - b);
  let days = expand(primary);
  const list = primary.every(d => d.lista || d.grp);
  if (days.length > 1 && !list && !repeated) return null;
  if (!list && repeated && days.length > 1) {
    const span = days[days.length - 1] - days[0] + 1;
    if (span > 366) return null;
    const start = days[0]; days = Array.from({ length: span }, (_, i) => start + i);
  }
  if (except) {
    const excluded = new Set(expand(findDates(except[1], pubMs, ctx)));
    if (!excluded.size) return null;
    days = days.filter(d => !excluded.has(d));
  }
  if (!days.length || days.length > 366) return null;
  const at = (d, secs) => { const x = new Date(d * DAY); return romeMs(x.getUTCFullYear(), x.getUTCMonth() + 1, x.getUTCDate(), secs); };
  const giorni = days.map(d => [at(d, s), at(d + 1, e)]);
  return { from: giorni[0][0], to: giorni[giorni.length - 1][1], open: false, dated: true, ...(giorni.length > 1 ? { giorni } : {}) };
}
const INCIDENT = /\b(guast\w*|incident\w*|rallentament\w*|ritard\w*|traffico|interruzion\w*|interrott\w*|bloccat\w*|avari\w*|soccorso|malore|code)\b/;
function parseValidity(text, pubMs, kind = 'rss', ctx = null) {
  const t = noAccents(text.toLowerCase()), dates = findDates(text, pubMs, ctx);
  const untilNotice = /fino a (?:nuov[oa] (?:avviso|comunicazione|disposizione)|diversa comunicazione|cessate esigenze|data da destinarsi|revoca)|fino al ripristino|a tempo indeterminato/.test(t);
  // «fino al termine…», «dalle 20.30 al termine dei servizi», «a fine servizi»: fino a fine servizio di quel giorno (anche dopo mezzanotte)
  const untilEvent = /fino al(?:la)? (?:termine|fine|conclusione)\b|\bal(?:la)? (?:termine|fine|conclusione) (?:dei servizi|del servizio|della manifestazione|dell['’]evento|della giornata)|\ba fine serviz/.test(t);
  const slots = [...t.matchAll(/(?:dalle?|a partire dalle)\s+(?:ore\s+)?(\d{1,2})(?:[.:](\d{2}))?\s*(?:,\s*|e\s+)?(?:alle?|fino\s+alle?|sino\s+alle?)\s+(?:ore\s+)?(\d{1,2})(?:[.:](\d{2}))?/g)];
  if (!dates.length) {
    const p = cal.romeYmd(pubMs), day = romeMs(+p.slice(0, 4), +p.slice(4, 6), +p.slice(6, 8));
    const len = kind === 'tg' ? (INCIDENT.test(t) ? 2 * 3600e3 : UNDATED_TG_MS) : UNDATED_RSS_MS;
    if (untilNotice) return { from: pubMs, to: pubMs + OPEN_ENDED_MS, open: true, dated: false };
    if (slots.length === 1) {
      const s = tsec(slots[0][1], slots[0][2]), e = tsec(slots[0][3], slots[0][4]);
      if (s != null && e != null) { const from = day + s * 1000, to = day + e * 1000 + (e <= s ? DAY : 0); if (to > pubMs) return { from: Math.min(from, Math.max(pubMs, from)), to, open: false, dated: true }; }
    }
    const fa = /(?:fino|sino) alle\s+(?:ore\s+)?(\d{1,2})[.:](\d{2})/.exec(t), fe = fa ? tsec(fa[1], fa[2]) : null;    // "fino alle 12.00" senza data: oggi a quell'ora
    if (fe != null && !/(?:dalle|a partire dalle)\s+(?:ore\s+)?\d/.test(t) && day + fe * 1000 > pubMs) return { from: pubMs, to: day + fe * 1000, open: false, dated: true };
    const st = /(?:dalle|a partire dalle)\s+(?:ore\s+)?(\d{1,2})[.:](\d{2})/.exec(t), s = st ? tsec(st[1], st[2]) : null;
    if (s != null && day + s * 1000 > pubMs - 3600e3) { const from = day + s * 1000; return { from, to: from + len, open: false, dated: true, untilEnd: untilEvent || undefined }; }
    return { from: pubMs, to: pubMs + len, open: false, dated: false };
  }
  const overnight = overnightValidity(text, pubMs, ctx, dates, slots);
  if (overnight) return overnight;
  if (slots.length > 1) for (const d of dates) { delete d.s; delete d.e; }      // più fasce: giornata intera
  const one = slots.length === 1 && (t.match(/\b\d{1,2}[.:]\d{2}\b/g) || []).length <= 2 ? slots[0] : null;
  const g0 = one ? tsec(one[1], one[2]) : null, g1 = one ? tsec(one[3], one[4]) : null;
  const key = d => d.y * 10000 + d.m * 100 + d.d, byKey = (a, b) => key(a) - key(b);
  // A parità di giorno prevale l'ora esplicita sul titolo o sul sommario privo di ora.
  const froms = dates.filter(d => d.role !== 'to').sort((a, b) => byKey(a, b) || (a.s ?? Infinity) - (b.s ?? Infinity));
  const byEnd = (a, b) => byKey(a, b) || (a.e ?? -1) - (b.e ?? -1);
  const tos = dates.filter(d => d.role === 'to').sort(byEnd), all = dates.slice().sort(byEnd);
  const first = froms[0] || null, last = tos.length ? tos[tos.length - 1] : all[all.length - 1];
  const from = first ? romeMs(first.y, first.m, first.d, first.s ?? g0 ?? 0) : pubMs;
  let to, open = false;
  const distinct = new Set(all.map(key)).size;
  if (tos.length) to = romeMs(last.y, last.m, last.d, last.e ?? (key(last) === key(first || last) ? g1 : null) ?? 86399);
  else if (untilNotice || (first && distinct === 1 && last.e == null && g1 == null &&
    ((froms.some(d => key(d) === key(first) && d.dal) && !untilEvent) || /\b(?:fino|sino) al termine dei lavori\b/.test(t)))) { to = Math.max(from, romeMs(last.y, last.m, last.d, 0)) + OPEN_ENDED_MS; open = true; }
  else to = romeMs(last.y, last.m, last.d, last.e ?? g1 ?? 86399);
  if (untilEvent && !open && last.e == null && g1 == null) to = Math.max(to, from + 4 * 3600e3);   // evento senza ora di fine: almeno 4 ore (con l'ora di fine dichiarata vale quella: «alle 12:30 … e comunque fino al termine dei lavori»)
  if (to <= from) to = Math.max(romeMs(last.y, last.m, last.d, 86399), from + 3600e3);
  // UNA SOLA CORSA in un solo giorno («la corsa di linea 17 delle ore 15:20 … posticipata di un'ora circa», «soppressa la partenza delle 7.10»):
  // l'avviso riguarda quella partenza, non la giornata. Vale fino a 2 ore dopo l'orario della corsa, più il ritardo annunciato.
  const run = distinct === 1 && !open && !untilNotice && last.e == null && g1 == null && !slots.length
    ? new RegExp(`\\b(?:la|una|l['’]ultima|la prima|l['’]unica)\\s+(?:corsa|partenza)\\b[^.;]{0,60}?\\bdelle\\s+(?:ore\\s+)?${TM}`).exec(t) : null;
  if (run && !/\b(?:corse|partenze)\b/.test(t)) {
    const rs = tsec(run[1], run[2]), pp = /(?:posticipat|ritardat|rinviat)\w*\s+di\s+(?:circa\s+)?(un['’]ora|mezz['’]ora|(\d{1,3})\s*(minut\w*|or[ae]))/.exec(t);
    const extra = !pp ? 0 : /^un/.test(pp[1]) ? 3600 : /^mezz/.test(pp[1]) ? 1800 : +pp[2] * (/^or/.test(pp[3]) ? 3600 : 60);
    if (rs != null) { const end = romeMs(last.y, last.m, last.d, rs) + (extra + 2 * 3600) * 1000; if (end > from && end < to) to = end; }
  }
  // «fino al termine» si mostra così solo per un evento di un giorno; con una data di fine («fino al termine dei servizi di sabato 30 novembre») si mostra la data
  const sameDayEnd = cal.romeYmd(from) === cal.romeYmd(romeMs(last.y, last.m, last.d, 43200));
  // solo giorni di un elenco (nessun «dal… al…»): l'avviso vale in quei giorni, con la stessa fascia oraria se indicata
  const lista = !open && !tos.length && distinct >= 2 && all.every(d => d.lista) ? [...new Map(all.map(d => [key(d), d])).values()] : null;
  let giorni = lista ? lista.map(d => [romeMs(d.y, d.m, d.d, d.s ?? g0 ?? 0), romeMs(d.y, d.m, d.d, d.e ?? g1 ?? 86399)]).filter(([a, b]) => b > a) : null;
  const g = !lista && !open && all.length && all.every(d => d.grp && d.grp === all[0].grp) ? all[0] : null;
  if (g) { const s = first?.s ?? g0, e = last.e ?? g1; if (s != null && e != null && e > s) { giorni = g.grp.map(n => [romeMs(g.y, g.m, n, s), romeMs(g.y, g.m, n, e)]); to = giorni[giorni.length - 1][1]; } }
  return { from, to, open, dated: true, untilEnd: (!open && untilEvent && sameDayEnd && last.e == null && !tos.some(d => d.e != null)) || undefined, ...(giorni?.length >= 2 ? { giorni } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------
// LINEE E FERMATE CITATE
// ---------------------------------------------------------------------------------------------------------------------
// Le regole sono generali, non per singolo avviso: vedi i commenti di analyze(). Prima di cercare le linee si tolgono date e orari ("31 ottobre", "9.30"), che sembrerebbero linee.
// parola che introduce una linea (e servizio che indica: "bus", "tram" = automobilistico; "vaporetto", "di navigazione" = navigazione)
const TRIG = /\b(?:linee|linea|navett[ae]|autobus|bus|tram|tranvi[ae]|vaporett[oi]|battell[oi]|motonav[ie])\b(?:\s+(?:di\s+navigazione|automobilistic[ahei]+|tranviari[ae]|urban[ae]|extraurban[ae]|notturn[ae]|interessat[ae]|coinvolt[ae]|deviat[ae]|sospes[ae]|soppress[ae]|modificat[ae]|limitat[ae]))*\s*(?:n\.|nr\.?|numero)?\s*[:'‘’]?\s*/gi;
const hintOf = w => /autobus|\bbus|tram|tranvi|automobilistic|extraurban|urban/i.test(w) ? 'aut' : /vaporett|battell|motonav|navigazione/i.test(w) ? 'nav' : null;
// codice di linea: 4.1, 31H, 6L, T1, N, NLN, 9S…  (solo maiuscole: "bus sostitutivi" non è una linea); non seguito da un'unità ("10 minuti")
const TOK = /^([A-Z]{0,3}\d{1,3}(?:\.\d)?[A-Z]{0,2}|[A-Z]{1,3})(?![A-Za-z0-9])(?!\s*(?:minut|min\b|ore\b|or[ae]\b|km|metri|m\b|cm\b|corse|%|°|euro|persone|giorni|volte))/;
const SEP = /^(?:\s*(?:,|\/|&|\+|-|–|\be\b|\bed\b)\s*|\s+)/;
// elenco di codici dopo la parola di linea; separati solo da spazio continuano solo se entrambi hanno cifre ("linee 4.1 4.2", non "linee 17 N 5")
function listAfter(s) {
  const toks = []; let i = 0;
  for (;;) {
    const m = TOK.exec(s.slice(i)); if (!m) break;
    toks.push(m[1]); i += m[0].length;
    const sp = SEP.exec(s.slice(i)); if (!sp) break;
    const nx = TOK.exec(s.slice(i + sp[0].length)); if (!nx) break;
    if (!sp[0].trim() && !(/\d/.test(m[1]) && /\d/.test(nx[1]))) break;
    i += sp[0].length;
  }
  return { toks, rest: s.slice(i) };
}
// 🚏 (U+1F68F, «fermata») non indica il servizio: il canale lo usa anche come punto elenco negli avvisi di navigazione («🚏 sospensione approdo…»)
const AUT_EMO = /[\u{1F68C}\u{1F68D}\u{1F68E}\u{1F68B}\u{1F68A}\u{1F683}]/gu, NAV_EMO = /[\u26F4\u26F5\u{1F6F3}\u{1F6F6}\u{1F6A4}\u{1F6E5}\u{1F6A2}\u2693]/gu;
// parole che indicano il tipo di servizio (usate solo per scegliere tra due linee con lo stesso numero, e come indizio per le fermate)
const AUT_WORDS = /\b(bus|autobus|automobilistic\w*|tranvia\w*|tram|mestre|marghera|favaro|chirignago|terraferma|extraurban\w*|urban[oa]|rotatoria|deviazion\w*|capolinea)\b/gi;
const NAV_WORDS = /\b(pontil\w*|imbarcader\w*|approd[oi]|vaporett\w*|battell\w*|navigazione|lagun\w*|motonav\w*|lido|giudecca|murano|burano|pellestrina|torcello|san michele|cimitero di s\.?)\b/gi;
const count = (re, t) => (t.match(re) || []).length;

// Fermate citate in qualunque punto del testo: sequenze di 1-5 parole che iniziano con la maiuscola e coincidono con il nome di una fermata del GTFS.
// byName contiene il nome completo ("Riva de Biasio "A"") e il nome senza lettera di pontile ("Riva de Biasio"): senza lettera valgono tutti i pontili omonimi.
// Ritorna Map(nome normalizzato -> { ids, strong }): "strong" = nome sicuro (più parole, tra virgolette, dopo "fermata/pontile/capolinea", o in un percorso "A – B – C").
const STREET = /(?:\b(?:via|viale|v\.le|piazza|p\.za|piazzale|p\.le|corso|largo|calle|strada|ponte|rio|riva|campo|fondamenta|salizada)\s+)$/i;   // "via Torino", "rio Terà": una strada, non la fermata omonima
const CUE = /(?:fermat\w*|pontil\w*|capolinea|capilinea|stazione|[“«"'‘])\s*(?:di\s+|del\s+|della\s+|dello\s+|dei\s+|a\s+)?$/i;
// FERMATE CHE NON SONO TOCCATE DALL'AVVISO (archivio ottobre-novembre 2026):
//  · direzione della corsa: «Linea 6 in direzione P.le Roma», «per Lido S.M.E.» (San Basilio: l'avviso finiva su tutti i pontili di P.le Roma);
//  · fermata sostitutiva: «utilizzeranno il vicino impianto di Zattere "A"», «fermata sostitutiva al vicino impianto di Tre Archi»;
//  · capilinea nel nome della linea: «linea 5E Noale/Maerne Fs – Venezia/Mestre» (non sono fermate del disservizio).
const NOT_AFFECTED = /(?:\b(?:direzion[ei]|verso|provenient\w* da)\s+(?:di\s+)?|\bper\s+|\b(?:vicin[oa]|sostitutiv[oa]|alternativ[oa]|provvisori[oa])\s+(?:impianto|approdo|pontile|fermata)\s+(?:di\s+|del\s+|della\s+|a\s+|al\s+)?|\b(?:impianto|approdo|pontile|fermata)\s+(?:sostitutiv[oa]|alternativ[oa])\s+(?:al\s+|alla\s+|a\s+|di\s+)?(?:vicin[oa]\s+)?(?:impianto|approdo|pontile|fermata)?\s*(?:di\s+)?)$/i;
function lineDescRanges(text) {
  const out = [];
  for (const m of text.matchAll(/\b(?:linea|linee)\s+[A-Z0-9][A-Z0-9.]{0,5}\s+([A-ZÀ-Ý][^,.;:\n()]{2,80}?)(?=\s+(?:sono|subisc\w*|effettu\w*|vien\w*|vengono|è|devia\w*|in direzione|direzione|dalle|da|nel|nei|per)\b|[,.;:\n(]|$)/g))
    if (/[–—\-\/]/.test(m[1])) out.push([m.index + m[0].length - m[1].length, m.index + m[0].length]);
  // elenco «Linee 48H Martellago – Mestre, 5E Noale – Mestre», «Linea Extraurbana HE Martellago – Noale»
  for (const m of text.matchAll(/(?:,|\s(?:e|ed)|\b(?:Linea|Linee)|\b(?:[Ll]inea|[Ll]inee)\s+(?:[Ee]xtraurban[ae]|[Uu]rban[ae])|\b(?:linea|linee))\s+([A-Z]{0,3}\d{0,3}(?:\.\d)?[A-Z]{0,2})\s+([A-ZÀ-Ý][^,.;:\n()]{2,60}?)(?=\s+(?:sono|subisc\w*|effettu\w*|vien\w*|vengono|è|devia\w*|provenient\w*|in direzione|direzione|dalle|da|nel|nei|per)\b|[,.;:\n(]|$)/g))
    if (m[1] && /[–—]|\s-\s/.test(m[2])) out.push([m.index + m[0].length - m[2].length, m.index + m[0].length]);
  return out;
}
function stopMentions(text, byName, skip = null) {
  const found = new Map(), hits = []; if (!byName?.size) return found;
  const toks = [...text.matchAll(/[A-Za-zÀ-ÿ0-9][A-Za-zÀ-ÿ0-9.'’]*/g)].map(m => ({ w: m[0], at: m.index, end: m.index + m[0].length }));
  for (let i = 0; i < toks.length;) {
    let hit = null;
    if (/^[A-ZÀ-Ý]/.test(toks[i].w)) for (let n = Math.min(5, toks.length - i); n >= 1; n--) {
      const k0 = norm(toks.slice(i, i + n).map(t => t.w).join(' ')); if (k0.length < 4) continue;
      // «San Basilio», «San Marco Giardinetti», «Sant'Elena»: nei GTFS «S. Basilio», «S. Marco Giardinetti», «S.Elena» (avvisi del 3/11 e del 6/10/2026)
      const k = byName.has(k0) ? k0 : k0.replace(/\b(?:san|santa|santo|sant|ss)\b/g, 's');
      if (byName.has(k)) { hit = { k, n }; break; }
    }
    if (hit) {
      const first = toks[i], last = toks[i + hit.n - 1], before = text.slice(Math.max(0, first.at - 40), first.at);
      if (hit.n === 1 && STREET.test(before)) { i++; continue; }
      if (NOT_AFFECTED.test(text.slice(Math.max(0, first.at - 60), first.at))) { i += hit.n; continue; }
      if (skip && skip(first.at)) { i += hit.n; continue; }                   // citata nella frase dell'alternativa
      hits.push({ k: hit.k, n: hit.n, at: first.at, end: last.end, cue: CUE.test(before) }); i += hit.n;
    } else i++;
  }
  // un nome di una sola parola ("Crea", "Lido") è un luogo, non una fermata, a meno che sia introdotto da un indizio o stia in un percorso "Ferrovia – Riva de Biasio – Guglie"
  hits.forEach((h, j) => {
    const linked = (x, y) => x && y && /^\s*(?:[–—→>-]|,)\s*$/.test(text.slice(x.end, y.at));
    h.strong = h.n > 1 || h.cue || linked(h, hits[j + 1]) || linked(hits[j - 1], h);
    const prev = found.get(h.k); found.set(h.k, { ids: byName.get(h.k), strong: h.strong || !!prev?.strong });
  });
  return found;
}

// Analisi completa del testo di un avviso: linee (con servizio corretto), fermate (con nome e servizio). Sciopero: nessuna linea né fermata.
// Regole generali (valgono per qualunque avviso):
//  · una linea è tale solo se segue "linea/linee/navetta" ed esiste nel GTFS; una lettera sola ("A") solo in prima posizione e non seguita da una parola minuscola ("A partire dalle…");
//  · se il numero esiste in entrambi i servizi, si sceglie dalle fermate citate che la linea serve davvero; senza prove, nessuna delle due;
//  · se le fermate sicure del testo sono tutte di un servizio, una linea dell'altro servizio che non ne serve nessuna viene scartata;
//  · con linee nell'avviso restano solo le fermate (id) realmente servite da quelle linee.
function analyze(title, text, ctx) {
  const r = analyzeBase(title, text, ctx); return withWater(r, title + '\n' + text, ctx);
}
const { altRanges, inAlt } = aiv;                                    // frasi che offrono un'alternativa (avvisi-ai.js)

function analyzeBase(title, text, ctx) {
  const full = title + '\n' + text, empty = { lines: [], stops: [], stopNames: [] };
  if (/sciopero/i.test(title) || /^\s*[^\n]{0,80}\bsciopero\b/i.test(text)) return empty;
  const altFull = altRanges(full);
  const descs = lineDescRanges(full);
  const known = ctx.known, mentions = stopMentions(full, ctx.byName, at => inAlt(altFull, at) || descs.some(([a, b]) => at >= a && at < b)), strongIds = new Set(), mSrc = new Set();
  for (const v of mentions.values()) if (v.strong) for (const id of v.ids) { strongIds.add(id); mSrc.add(id.split(':')[0]); }
  const gAut = count(AUT_WORDS, full) + 2 * count(AUT_EMO, full), gNav = count(NAV_WORDS, full) + 2 * count(NAV_EMO, full);
  const served = x => ctx.lineStops?.get(x.s + ':' + String(x.n).toUpperCase());
  const hits = x => { const sv = served(x); let n = 0; if (sv) for (const id of strongIds) if (sv.has(id)) n++; return n; };
  const lines = new Map();
  const clean = full.replace(new RegExp(`(?<![\\w.,/])\\d{1,2}(?:\\s*,\\s*\\d{1,2})*(?:\\s*[-–]\\s*\\d{1,2}|\\s+(?:e|ed|al)\\s+\\d{1,2})?\\s+${MON_RE}(?:\\s+\\d{4})?`, 'gi'), ' ')   // date (anche «10, 11 e 12 novembre»), ma non «9E 27 Ottobre».replace(/\b\d{1,2}[.:]\d{2}\b/g, ' ')
    .replace(/[“"]\s*[A-Z]\s*[”"]/g, ' ');                      // "B", "D" tra virgolette doppie = lettera del pontile, non una linea
  const kn = tok => known?.get(String(tok).replace(/[./]+$/, '').toUpperCase());
  const titleSvc = /navigazione|vaporett|battell|motonav/i.test(title) && !/automobilistic|autobus|\bbus\b|\btram\b/i.test(title) ? 'nav'
    : /automobilistic|autobus|\bbus\b|\btram\b/i.test(title) && !/navigazione|vaporett|battell/i.test(title) ? 'aut' : null;
  const decide = (tok, around, hint, strong = false) => {
    let c = kn(tok); if (!c) return;
    // SERVIZIO DETTO ESPLICITAMENTE («i bus della linea 9», «vaporetto 2», intestazione «SERVIZIO DI NAVIGAZIONE» confermata dal lessico del testo)
    // e linea che esiste solo nell'altro servizio: è un'altra linea (o una linea non nel GTFS), non si mette sul servizio sbagliato (Marcon, 11/10/2026)
    if (hint && strong && !c.some(x => x.s === hint)) return;
    // AVVISO DI UN SOLO SERVIZIO NEL TITOLO («servizio di navigazione: orari invernali», «Viene inoltre sospesa la linea 7»: la 7 stagionale dei
    // battelli, non il bus 7 di Mestre): una linea che esiste solo nell'altro servizio, senza indizi di quel servizio vicino, non si attribuisce
    if ((!hint || !strong) && titleSvc && c.every(x => x.s !== titleSvc)) {
      const near = around.slice(70, 240);                       // ≈ 80 caratteri prima e dopo la linea (around parte 150 caratteri prima)
      const cue = titleSvc === 'nav' ? count(AUT_WORDS, near) + count(AUT_EMO, near) : count(NAV_WORDS, near) + count(NAV_EMO, near);
      if (!cue) return;
    }
    if (hint && c.length > 1 && c.some(x => x.s === hint)) c = c.filter(x => x.s === hint);     // "bus 2", "vaporetto 2": il servizio è detto
    let pick = c;
    if (c.length > 1) {
      const la = count(AUT_WORDS, around) + 2 * count(AUT_EMO, around), ln = count(NAV_WORDS, around) + 2 * count(NAV_EMO, around);
      const sc = c.map(x => hits(x) * 4 + (mSrc.size === 1 && mSrc.has(x.s) ? 3 : 0) + (x.s === 'aut' ? 2 * la + gAut : 2 * ln + gNav));
      const best = Math.max(...sc), top = c.filter((_, i) => sc[i] === best);
      pick = top.length === 1 && best > 0 ? top : [];   // numero ambiguo senza prove: meglio non indicare la linea che indicarne una sbagliata
    }
    for (const x of pick) {
      // altro servizio, e nessuna delle fermate citate è sua: scartata, a meno che il servizio sia detto dal testo per quell'elenco («SERVIZIO AUTOMOBILISTICO… linee 2, 4L…»)
      if (x.s !== hint && mSrc.size === 1 && !mSrc.has(x.s) && served(x) && !hits(x)) continue;
      lines.set(x.s + ':' + x.n, { n: x.n, s: x.s, c: x.c || null });
    }
  };
  const altClean = altRanges(clean);
  // linee: elenchi che seguono una parola di linea ("linee 9S, 21 e 56E", "bus 7", "tram T1", "vaporetto 4.1", "linee interessate: 2, 6") e i tram T1/T2 ovunque
  for (const m of clean.matchAll(TRIG)) {
    if (inAlt(altClean, m.index)) continue;
    const rest = clean.slice(m.index + m[0].length), { toks, rest: after } = listAfter(rest); if (!toks.length) continue;
    // elenco «codice + percorso» («linee 15 Mestre FS - Aeroporto e 19 Venezia - Altinia»): dopo ogni descrizione può seguire un altro codice
    if (/^\s+[A-ZÀ-Ý][a-zà-ÿ]/.test(after)) {
      const clause = after.slice(0, 220).split(/[.;:](?:\s|$)|\n/)[0];
      for (const x of clause.matchAll(/(?:,|\s(?:e|ed))\s+([A-Z]{0,3}\d{1,3}(?:\.\d)?[A-Z]{0,2})\s+(?=[A-ZÀ-Ý][a-zà-ÿ])/g)) if (kn(x[1])) toks.push(x[1]);
    }
    const around = clean.slice(Math.max(0, m.index - 150), m.index + 250);
    // servizio dell'elenco: detto dalla parola («bus 2»); altrimenti dalle linee dell'elenco che esistono in un solo servizio («linee 2, 4L, 6, 6L e 7»:
    // 4L, 6L e 7 sono solo bus, quindi anche 2 e 6); altrimenti dall'intestazione di servizio più vicina prima dell'elenco («SERVIZIO AUTOMOBILISTICO URBANO - …»)
    // «i bus della linea 9», «gli autobus delle linee…», «il tram della linea…»: il mezzo detto subito prima vale come «bus 9»
    const pre = /\b(autobus|bus|tram|vaporett[oi]|battell[oi]|motonav[ie]|nav[ei] traghetto|ferry)\s+(?:della|delle|di|del|dei)\s*$/i.exec(clean.slice(Math.max(0, m.index - 30), m.index));
    let hint = hintOf(m[0]) || (pre ? (/autobus|bus|tram/i.test(pre[1]) ? 'aut' : 'nav') : null), strong = !!hint;
    if (!hint) {
      const one = new Set(toks.map(kn).filter(c => c && new Set(c.map(x => x.s)).size === 1).map(c => c[0].s));
      if (one.size === 1) hint = [...one][0];
    }
    if (!hint) {
      const back = clean.slice(Math.max(0, m.index - 300), m.index);
      const ia = Math.max(...[...back.matchAll(/automobilistic\w*|\bautobus\b|\bbus\b|\btram\b/gi)].map(x => x.index), -1);
      const iv = Math.max(...[...back.matchAll(/\bnavigazione\b|vaporett\w*|battell\w*|motonav\w*/gi)].map(x => x.index), -1);
      if (ia !== iv) { hint = ia > iv ? 'aut' : 'nav'; strong = hint === 'nav' ? gNav > gAut : gAut > gNav; }   // intestazione confermata dal lessico del testo
    }
    toks.forEach((tok, j) => {
      // una lettera sola che è anche una parola italiana («linea 13 e A partire…», «E inoltre»): linea solo se prima dell'elenco e non seguita da una
      // parola minuscola; le altre lettere (N) sono codici di linea anche in fondo a un elenco («linee 1, 2 e N provenienti…»)
      if (/^[AEIO]$/.test(tok) && (j > 0 || /^\s*[a-zà-ÿ]/.test(after))) return;
      if (/^[A-Z]$/.test(tok) && j === 0 && toks.length === 1 && /^\s*[a-zà-ÿ]/.test(after) && !/\blinea\s*$/i.test(m[0].trim())) return;
      decide(tok, around, hint, strong);
    });
  }
  for (const m of clean.matchAll(/(?<![A-Za-z0-9])(T[1-9])(?![A-Za-z0-9])/g)) { if (!inAlt(altClean, m.index)) decide(m[1], clean.slice(Math.max(0, m.index - 150), m.index + 250), 'aut'); }   // tram
  // «People Mover» (navetta P.le Roma – Tronchetto) è la linea PM della rete automobilistica, anche quando il testo non dice «linea PM»
  // ma non quando è una voce di un elenco di reti o di personale («reti di navigazione, automobilistico, tranviario e People Mover»: avviso di rete)
  for (const m of clean.matchAll(/\bpeople[\s-]*mover\b/gi)) {
    if (inAlt(altClean, m.index)) continue;
    const w = clean.slice(Math.max(0, m.index - 120), m.index + 40);
    const reti = ['autobus', 'tram', 'navigazione', 'automobilistic', 'tranviari'].filter(x => new RegExp(x, 'i').test(w)).length;
    const dopo = clean.slice(m.index, m.index + 90).split(/[.;\n]/)[0];   // stessa frase
    if (/\breti?\b|personale|parcheggi/i.test(w) || reti >= 2 || /normal[ei]\s+orari|regolar|confermat/i.test(dopo)) continue;   // elenco di reti o servizio regolare
    decide('PM', clean.slice(Math.max(0, m.index - 150), m.index + 250), 'aut');
  }
  const lead = /^\s*(?:linea\s+)?([A-Z0-9][A-Z0-9.]{0,5})\s*[:–-]/.exec(text); if (lead && !/^[A-Z]$/.test(lead[1])) decide(lead[1], full.slice(0, 400), null);
  const lineList = [...lines.values()].slice(0, 40), srcs = new Set(lineList.map(l => l.s));
  // fermate: con linee nell'avviso, solo le fermate (id) servite da almeno una di quelle linee; senza linee, solo nomi sicuri del servizio indicato dal testo
  let want = null; if (!srcs.size) { if (gNav >= gAut + 2) want = new Set(['nav']); else if (gAut >= gNav + 2) want = new Set(['aut']); }
  const ids = [], names = new Map();
  // FERMATA INDICATA CON IL SUO CODICE («la fermata di Mestre FS C3 ID164»): è quella, e non le altre con un nome simile («Stazione Mestre FS»)
  const exact = [];
  for (const x of full.matchAll(/\b(?:ID|Id|id|cod(?:ice)?\.?\s*fermata|fermata\s+n\.?)\s*[:.°n]?\s*(\d{1,5})\b/g)) {
    const c = ['aut', 'nav'].map(src => `${src}:${x[1]}`).filter(id => ctx.nameOf?.(id));
    const pick = c.length > 1 ? c.filter(id => id.startsWith(gNav > gAut ? 'nav' : 'aut')) : c;
    for (const id of pick) if (!exact.includes(id)) exact.push(id);
  }
  const exactNames = exact.map(id => norm(ctx.nameOf(id)));
  for (const id of exact) { const src = id.split(':')[0], nm = ctx.nameOf(id); ids.push(id); names.set(src + '|' + nm, { n: nm, s: src }); }
  for (const [k, v] of mentions) for (const id of v.ids) {
    if (exactNames.some(e => e.startsWith(k) || k.startsWith(e))) continue;           // stesso nome della fermata indicata con il codice
    const src = id.split(':')[0];
    // un nome di una sola parola senza indizi («in direzione Venezia», «19 Venezia - Altinia», «Lido») è un luogo, non una fermata: serve sempre un nome sicuro
    if (!v.strong) continue;
    if (srcs.size) {
      if (!lineList.some(l => l.s === src && (served(l)?.has(id) ?? true))) continue;
    } else if (want && !want.has(src)) continue;
    const nm = ctx.nameOf ? ctx.nameOf(id) : k; ids.push(id); names.set(src + '|' + nm, { n: nm, s: src });
  }
  // avvisi generali sugli orari (centinaia di fermate citate di passaggio): niente segnalazione sulle fermate
  // (e molte linee: avviso di rete, non di singole linee: resta nell'elenco ma non si appende a fermate e mezzi)
  const general = /\borari\b|modifiche ai? serviz/i.test(title) || names.size > 30 || lineList.length > 12;
  return { lines: lineList, stops: general ? [] : [...new Set(ids)].slice(0, 80), stopNames: general ? [] : [...names.values()].slice(0, 30), general: general || undefined };
}


// ---------------------------------------------------------------------------------------------------------------------
// ACQUA ALTA — piano ACTV «Acqua alta: servizi di navigazione previsti» (https://actv.avmspa.it/it/content/acqua-alta-servizi-di-navigazione-previsti)
// Quando un avviso (sito o Telegram) parla di acqua alta con un livello previsto, si applicano le disposizioni della pagina ACTV per quel livello:
// i limiti valgono "oltre" la soglia e sono cumulativi. Le linee e i pontili sono quelli del GTFS di navigazione; il testo dell'avviso ufficiale resta sempre prevalente.
// ---------------------------------------------------------------------------------------------------------------------
const AA_URL = 'https://actv.avmspa.it/it/content/acqua-alta-servizi-di-navigazione-previsti';
const AA_RE = /acqua\s+alta|alta\s+marea|picco\s+di\s+marea|\bmarea\b/i;
// livello previsto (cm): "+120", "110 cm", "tra 100 e 120 cm" -> il massimo. Si ignorano le soglie ("oltre 85 cm", "sopra i 110", ">100") e valori fuori scala.
function waterLevel(text) {
  const t = String(text), vals = [];
  for (const m of t.matchAll(/(?:\+\s*(\d{2,3})\b|\b(\d{2,3})\s*(?:cm|centimetri)\b)/gi)) {
    const v = +(m[1] || m[2]), before = t.slice(Math.max(0, m.index - 22), m.index).toLowerCase();
    if (/(oltre|sopra|superiore\s+a|superiori\s+a|soglia|>|almeno|da)\s*(?:i|a|di|ai|ad)?\s*$/.test(before) && !/\+/.test(m[0])) continue;
    if (v >= 80 && v <= 200) vals.push(v);
  }
  return vals.length ? Math.max(...vals) : null;
}
// disposizioni cumulative per soglia. lines: numeri di linea di navigazione; stops: [espressione sul nome normalizzato]; txt: riga mostrata
const AA_RULES = [
  { over: 85, stops: [/^s marcuola casino b$/], txt: 'S. Marcuola (direzione Rialto / S. Marco): fermata sospesa.' },
  { over: 95, lines: ['2', '3', '4.1', '4.2', '5.1', '5.2', '6'], stops: [/^ferrovia c$/, /^ferrovia d$/],
    txt: 'Linea 2 limitata a S. Zaccaria "B" – Tronchetto e S. Marco Giardinetti – P.le Roma (spola fino a +135 cm); linea 3 sospesa; 4.1 da Fondamente Nove a Tre Archi; 4.2 da Fondamente Nove a S. Zaccaria; 5.1 limitata a Lido S.M.E. "A" – Ospedale – Fondamente Nove – Tre Archi; 5.2 e 6 deviate via Canal Grande tra P.le Roma "D" e Lido S.M.E. "B" (a Ferrovia fermano a "C" verso P.le Roma e a "D" verso Lido). Le altre linee sono regolari. Di notte (20–7) sospesi gli approdi Murano Colonna "A" e "B".' },
  { over: 120, stops: [/^zattere b$/], txt: 'Zattere (direzione S. Marco – Lido): fermata sospesa.' },
  { over: 125, stops: [/^rialto c$/, /^rialto d$/], txt: 'Rialto "C" e "D" (linea 2): passerelle non più agibili.' },
  { over: 135, stops: [/^murano colonna [abc]$/, /^murano venier$/], txt: 'Murano: stop al transito sotto il ponte Vivarini; linee 4.1 e 4.2 sospese tra Colonna e Venier.' },
  { over: 140, allNav: true, txt: 'Servizio di linea sospeso: restano solo collegamenti con le isole dagli impianti ancora accessibili.' },
];
function waterPlan(full, ctx) {
  if (!AA_RE.test(full)) return null;
  const level = waterLevel(full); if (level == null) return null;
  return planForLevel(level, ctx);
}
function planForLevel(level, ctx) {
  if (!(level > 85)) return null;
  const lines = new Map(), ids = [], names = new Map(), plan = [];
  for (const r of AA_RULES) {
    if (level <= r.over) continue;
    plan.push(r.txt);
    for (const n of r.lines || []) for (const x of ctx.known?.get(n.toUpperCase()) || []) if (x.s === 'nav') lines.set('nav:' + x.n, { n: x.n, s: 'nav', c: x.c || null });
    if (r.allNav) for (const l of ctx.known?.values() || []) for (const x of l) if (x.s === 'nav') lines.set('nav:' + x.n, { n: x.n, s: 'nav', c: x.c || null });
    for (const re of r.stops || []) for (const [k, list] of ctx.byName || []) if (re.test(k)) for (const id of list) {
      if (!id.startsWith('nav:') || ids.includes(id)) continue;
      const nm = ctx.nameOf ? ctx.nameOf(id) : k; ids.push(id); names.set('nav|' + nm, { n: nm, s: 'nav' });
    }
  }
  return { level, lines: [...lines.values()], stops: ids, stopNames: [...names.values()], plan, planUrl: AA_URL };
}
// AVVISO AUTOMATICO dal livello di marea (misurato ora o previsto nelle prossime 12 ore): serve quando ACTV non pubblica nulla.
// Ha la precedenza ogni comunicazione ufficiale con un piano acqua alta (sito ACTV o Telegram): in quel caso l'automatico sparisce e l'avviso ufficiale riporta il livello misurato come conferma.
let tideSource = () => null;
let fogPlan = null;
async function refreshFogPlan() {
  fogPlan = fog.parsePlan(await fetchText(fog.PLAN, [], 8000), toText);
  ST.gen = (ST.gen || 0) + 1;
}
function setTideSource(fn) { tideSource = fn; ST.cache = null; ST.gen = (ST.gen || 0) + 1; }
const hhmm = ms => { const p = cal.romeParts(ms), s = p.secs; return String(Math.floor(s / 3600)).padStart(2, '0') + ':' + String(Math.floor(s % 3600 / 60)).padStart(2, '0'); };
// Acqua alta: valgono INSIEME il livello misurato, la previsione (picco nelle prossime 12 ore) e gli avvisi ufficiali (Telegram / sito ACTV).
//  · livello di riferimento = il più alto fra misurato, previsto e indicato dall'avviso ufficiale; il piano ACTV si applica a quel livello;
//  · con un avviso ufficiale che indica il livello: resta solo quello, completato con il piano per il livello di riferimento e con misura e previsione;
//  · senza: compare l'avviso calcolato; se un avviso ufficiale parla di acqua alta senza livello, l'avviso calcolato risulta "confermato" e vi rimanda.
const AA_MENTION = /acqua\s+alta|alta\s+marea|picco\s+di\s+marea/i;
function autoWater(now, ctx, items = []) {
  let snap = null; try { snap = tideSource(); } catch { /* dato non disponibile */ }
  const measured = snap && !snap.stale ? snap.cm : null, peak = snap?.peak || null;
  // marea tornata sotto 85 cm (misura recente) e nessun picco oltre 85 cm previsto: gli avvisi ufficiali di acqua alta SENZA date, pubblicati da più di un'ora, sono finiti
  if (measured != null && measured <= 85 && !(peak && peak.cm > 85)) for (const it of items) if (it.source !== 'auto' && !it.dated && now - it.published > 3600e3 && (it.water || AA_MENTION.test(it.title + ' ' + it.text))) it.to = Math.min(it.to, now - 1);
  const live = items.filter(it => it.source !== 'auto' && !it.drop && !it.resolved && it.from <= now + UPCOMING_MS && it.to >= now);
  const offs = live.filter(it => it.water).sort((x, y) => y.published - x.published), mentions = live.filter(it => !it.water && AA_MENTION.test(it.title + ' ' + it.text));
  const official = offs.length ? Math.max(...offs.map(it => it.water.level)) : null;
  const level = Math.max(measured ?? -999, peak ? peak.cm : -999, official ?? -999), plan = planForLevel(level, ctx);
  const water = { level, url: AA_URL, measured, forecast: peak && peak.cm > 85 ? peak : null, official, confirmed: !!(offs.length || mentions.length) };
  if (offs.length) {                                                         // avviso ufficiale con livello: si completa quello
    const main = offs[0], p = plan || planForLevel(official, ctx);
    if (p) {
      main.water = { ...water, plan: p.plan };
      const lk = new Set(main.lines.map(l => l.s + ':' + l.n)); for (const l of p.lines) if (!lk.has(l.s + ':' + l.n)) main.lines.push(l);
      main.stops = [...new Set([...main.stops, ...p.stops])]; const nk = new Set(main.stopNames.map(s => s.s + '|' + s.n)); for (const s of p.stopNames) if (!nk.has(s.s + '|' + s.n)) main.stopNames.push(s);
    }
    for (const it of offs.slice(1)) it.water = { ...it.water, measured, forecast: water.forecast };
    return { measured, item: null };
  }
  if (!plan || (measured == null || measured <= 85) && !(peak && peak.cm > 85)) return { measured, item: null };
  const nowHigh = measured != null && measured > 85, from = nowHigh ? now - 60e3 : Math.max(now - 60e3, peak.ts - 2 * 3600e3);
  const parts = [measured != null ? `Livello misurato ${measured} cm` : null, peak && peak.cm > 85 ? `picco previsto ${peak.cm} cm alle ${hhmm(peak.ts)}` : null].filter(Boolean).join(', ');
  const conf = mentions[0];
  return { measured, item: { id: 'auto-acqua-alta', source: 'auto', title: `Acqua alta: marea oltre 85 cm (${level} cm)`,
    text: `${parts}. ${conf ? `Confermato dall'avviso ufficiale «${short(conf.title, 80)}»` : 'Nessun avviso ufficiale rilevato'}: sono indicate le disposizioni del piano ACTV per questo livello. Fa fede la comunicazione ufficiale.`,
    url: AA_URL, tgUrl: conf ? (conf.tgUrl || conf.url) : undefined, published: now, from, to: nowHigh ? now + 20 * 60e3 : Math.max(peak.ts + 2 * 3600e3, now + 20 * 60e3), open: false, dated: false,
    lines: plan.lines, stops: plan.stops, stopNames: plan.stopNames, water: { ...water, plan: plan.plan } } };
}
// unisce il piano acqua alta al risultato di analyze()
function withWater(res, full, ctx) {
  const w = waterPlan(full, ctx); if (!w) return res;
  const lines = new Map(res.lines.map(l => [l.s + ':' + l.n, l]));
  for (const l of w.lines) if (!lines.has(l.s + ':' + l.n)) lines.set(l.s + ':' + l.n, l);
  const names = new Map(res.stopNames.map(s => [s.s + '|' + s.n, s])); for (const s of w.stopNames) names.set(s.s + '|' + s.n, s);
  return { ...res, general: undefined, lines: [...lines.values()].slice(0, 40), stops: [...new Set([...res.stops, ...w.stops])].slice(0, 100), stopNames: [...names.values()].slice(0, 40),
    water: { level: w.level, plan: w.plan, url: w.planUrl } };
}

// ---------------------------------------------------------------------------------------------------------------------
// LETTURA DELLE FONTI
// ---------------------------------------------------------------------------------------------------------------------
const why = e => { const c = e && e.cause, d = c && (c.code || c.message); return (e && e.name === 'TimeoutError' ? 'timeout' : (e && e.message) || 'errore') + (d ? ` (${d})` : ''); };
async function fetchOnce(url, ms) {
  const u = new URL(url); if (u.protocol !== 'https:' || !OK_HOSTS.has(u.hostname)) throw new Error('dominio non ammesso');
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(ms), redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const fin = res.url ? new URL(res.url) : u; if (!OK_HOSTS.has(fin.hostname)) throw new Error('reindirizzamento non ammesso');
  const buf = Buffer.from(await res.arrayBuffer()); if (buf.length > MAX_BYTES) throw new Error('risposta troppo grande');
  return buf.toString('utf8');
}
// più indirizzi alternativi (stesso contenuto), timeout generoso (il piano gratuito di Render e il sito ACTV possono essere lenti) e un secondo tentativo
async function fetchText(url, alts = [], ms = 25000) {
  let last;
  for (const [i, x] of [url, ...alts].entries()) {
    for (let t = 0; t < (i === 0 ? 2 : 1); t++) {
      try { return await fetchOnce(x, ms); } catch (e) { last = new Error(`${new URL(x).hostname}: ${why(e)}`); if (/HTTP 4|non ammesso/.test(last.message)) break; }
    }
  }
  throw last;
}
const tag = (xml, name) => { const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i').exec(xml); return m ? m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').trim() : ''; };

// RSS: [{ key, title, url, text, pubMs }]
function parseRss(xml) {
  const out = [];
  for (const m of String(xml).matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const it = m[1], title = toText(tag(it, 'title')), url = safeUrl(toText(tag(it, 'link'))), pubMs = Date.parse(tag(it, 'pubDate')), guid = toText(tag(it, 'guid'));
    if (!title || !url || !Number.isFinite(pubMs)) continue;
    out.push({ key: 'rss:' + (guid || url), title: title.slice(0, 200), url, text: toText(tag(it, 'description')).replace(/^\s*Lingua\b[^\n]*\n?/im, '').trim(), pubMs });
  }
  return out;
}
// Telegram: [{ key, id, text, links, pubMs, url, replyTo?, quote? }]  (struttura nota della pagina pubblica: div.tgme_widget_message[data-post],
// div.tgme_widget_message_text, time[datetime]). RISPOSTE (a.tgme_widget_message_reply, es. «✅ T1 regolare» in risposta a «T1 e T2 fermi»):
// il testo è solo quello del messaggio (senza la citazione), replyTo è il numero del messaggio citato = riferimento esplicito all'evento.
function parseTelegram(html) {
  const out = [];
  const parts = String(html).split(/(?=<div class="tgme_widget_message_wrap)/);
  for (const p of parts) {
    const post = /data-post="[^"/]+\/(\d+)"/.exec(p); if (!post) continue;
    const rep = /<a class="tgme_widget_message_reply[^"]*"[^>]*\bhref="[^"]*\/(\d+)"[^>]*>([\s\S]*?)<\/a>/.exec(p);
    const q = rep ? p.replace(rep[0], ' ') : p;
    const body = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>\s*(?:<div class="tgme_widget_message_(?:footer|reactions)|<div class="tgme_widget_message_info|<\/div>)/.exec(q) || /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(q);
    const tm = /<time[^>]*datetime="([^"]+)"/.exec(p); const pubMs = tm ? Date.parse(tm[1]) : NaN;
    if (!body || !Number.isFinite(pubMs)) continue;
    const links = [...body[1].matchAll(/href="([^"]+)"/g)].map(x => safeUrl(decode(x[1]))).filter(Boolean);
    const it = { key: 'tg:' + post[1], id: +post[1], text: toText(body[1]), links, pubMs, url: SRC.tgBase + post[1] };
    if (rep && +rep[1] !== it.id) { it.replyTo = +rep[1]; const qt = /<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/.exec(rep[2]); if (qt) it.quote = toText(qt[1]).slice(0, 300); }
    out.push(it);
  }
  return out;
}
// Pagina di una notizia ACTV: dal primo titolo al piè di pagina, ripulita dal codice
function articleText(html) {
  let h = String(html); const i = h.search(/<h1\b/i); if (i >= 0) h = h.slice(i);
  const j = h.search(/<footer\b|id="footer"|class="footer"/i); if (j > 0) h = h.slice(0, j);
  return toText(h).slice(0, 6000);
}

// ---------------------------------------------------------------------------------------------------------------------
// STATO E CICLO DI AGGIORNAMENTO
// ---------------------------------------------------------------------------------------------------------------------
const ST = { rss: [], tg: [], pages: new Map(), rssAt: 0, tgAt: 0, rssOk: 0, tgOk: 0, errors: {}, logged: {}, ctx: () => ({ known: new Map(), byName: new Map() }) };
const idOf = key => crypto.createHash('sha1').update(key).digest('hex').slice(0, 10);

// contesto per riconoscere linee e fermate: forniti da server.js (dipendono dai GTFS in uso)
function setContext(fn) { ST.ctx = fn; ST.cache = null; ST.gen = (ST.gen || 0) + 1; }

// una riga di log solo quando lo stato cambia (nuovo errore, errore risolto, primo caricamento)
function note(src, err, ok) {
  const prev = ST.errors[src], first = !ST.logged[src]; ST.errors[src] = err; ST.logged[src] = true;
  if (err ? err !== prev : (prev || first)) console.log(`avvisi [${src === 'rss' ? 'sito ACTV' : 'Telegram'}]: ${err ? 'errore: ' + err : 'ok, ' + ok}`);
}
async function refreshRss() {
  ST.rssAt = Date.now();
  try {
    ST.rss = parseRss(await fetchText(SRC.rss, ['https://actv.avmspa.it/it/rss-news-feed'])).slice(0, 40);
    ST.rssOk = Date.now(); note('rss', null, `${ST.rss.length} notizie`);
    let n = 0;
    for (const it of ST.rss) {                                              // pagina completa solo per le notizie nuove (max 12 a giro)
      if (ST.pages.has(it.url) || n >= 12 || Date.now() - it.pubMs > 30 * DAY) continue;
      n++; try { ST.pages.set(it.url, articleText(await fetchText(it.url, [], 12000))); } catch { /* si usa il riassunto del feed */ }
    }
    for (const k of [...ST.pages.keys()]) if (!ST.rss.some(i => i.url === k)) ST.pages.delete(k);
  } catch (e) { note('rss', e.message); }
  ST.cache = null; ST.gen = (ST.gen || 0) + 1;
}
async function refreshTg() {
  ST.tgAt = Date.now();
  try { ST.tg = parseTelegram(await fetchText(SRC.tg, ['https://telegram.me/s/muoversivenezia'])).slice(-40); ST.tgOk = Date.now(); note('tg', null, `${ST.tg.length} messaggi`); }
  catch (e) { note('tg', e.message); }
  ST.cache = null; ST.gen = (ST.gen || 0) + 1;
}

const RELINK_NEWS = /\b(?:ripristin\w*|riattiv\w*|ulterior\w*|aggiornament\w*)\b/;   // messaggio con novità rispetto alla pagina: non si unisce oltre i 2 giorni
// «per aggiornamenti 👉 <link>», «aggiornamenti 👉», «news in continuo aggiornamento»: rimandi alla pagina, non novità (caso People Mover del 16/11/2026)
const POINTER_RE = /\b(?:per |info e |info ed |ed? )?(?:in continuo |in costante )?aggiornament\w*(?=[^a-z0-9]*(?:https?:\/\/|sui canali|sul sito|nella news|$))/gm;
const RELINK_MS = 2 * DAY;   // un messaggio Telegram si unisce alla notizia ACTV che cita solo se pubblicato entro 2 giorni da essa
const short = (s, n) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).replace(/\s\S*$/, '') + '…' : s; };

// ---------------------------------------------------------------------------------------------------------------------
// FILI DI AVVISI SULLO STESSO ARGOMENTO (come le app di navigazione: si vede l'ultima versione, e la fine quando l'evento finisce)
//  · un messaggio più recente sullo stesso argomento SOSTITUISCE il precedente ("aggiornamento"): il vecchio sparisce; se il nuovo non ha date eredita il periodo del vecchio;
//  · un messaggio di chiusura ("ripristinato", "servizio regolare", "terminata la manifestazione") CHIUDE i precedenti collegati e resta 1 ora come "risolto";
//  · un messaggio Telegram uguale a una notizia del sito ACTV non la duplica (si unisce, come quando contiene il link).
//  Stesso argomento = testo molto simile, oppure stesso tipo di evento con almeno una linea/fermata in comune o testo abbastanza simile.
//  Gli avvisi programmati lunghi (più di un giorno, es. lavori) si chiudono o si sostituiscono solo con testo molto simile: un guasto sulla stessa linea non li tocca.
// ---------------------------------------------------------------------------------------------------------------------
const SERVICE_MSG = /\b(?:pinned (?:a |an )?(?:photo|message|video|file|poll|sticker|gif|audio)|ha fissato|channel (?:photo|name) (?:updated|changed))\b/i;
const cleanTitle = s => String(s).replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}]/gu, ' ')
  .replace(/^(?:\s*#[\p{L}\p{N}_]+\s*[|·:\-–—]?\s*)+/u, '').replace(/^[\s|·:\-–—]+|[\s|·:\-–—]+$/g, '').replace(/\s{2,}/g, ' ').trim();
const STOPW = new Set(('alla alle allo agli dalla dalle della delle degli nella nelle negli sulla sulle con per tra fra che non come anche oggi domani fino '
  + 'avviso avvisi informa informano informiamo comunica comunicano servizio servizi actv muoversivenezia venezia linea linee corsa corse fermata fermate causa seguito '
  + 'previsto prevista previsti previste sono sara saranno potranno potrebbe essere stato stata questo questa quella dopo prima circa').split(' '));
const KINDS = [/acqua alta|marea/, /manifestazion|corteo|presidio|sfilata|maratona|regata|concerto|partita|processione/, /nebbia|visibilit/, /sciopero/,
  /\bvento\b|bora|maltempo|temporal|neve|ghiaccio|mareggiat/, /guast|avari|incident|soccorso|malore/, /lavori|cantiere|asfaltatur|chiusura (?:strad|ponte|rotatoria)/, /people mover/];
const CLOSE_RE = /\b(?:ripristinat\w*|ristabilit\w*|riattivat\w*|ripres[oaie]\b|riprend(?:e|ono)\b|tornat[oaie] (?:regolar\w*|in servizio|attiv\w*)|torna(?:no)? regolar\w*|regolarmente in servizio|(?:servizio|circolazione|transito) (?:e |sono )?(?:regolare|ripristinat\w*)|terminat[oaie]|conclus[oaie]|cessat[oaie]|revocat[oaie]|fine (?:dell[ae] )?(?:manifestazione|evento|emergenza|allerta)|riapert[oaie]|diradat[oaie]|dissolt[oaie]|rientrat[oaie]|di nuovo (?:attiv\w*|in servizio|regolar\w*)|(?:revoca|annullamento|differimento|rinvio) dello sciopero|sciopero (?:e |è )?(?:stato )?(?:revocato|annullato|differito|rinviato))\b/;
const wordsOf = it => new Set(norm(it.title + ' ' + String(it.text || '').slice(0, 260)).split(' ').filter(w => w.length >= 4 && !STOPW.has(w) && !/\d/.test(w)));
const kindsOf = it => { const s = noAccents((it.title + ' ' + it.text).toLowerCase()); return new Set(KINDS.map((re, i) => (re.test(s) ? i : -1)).filter(i => i >= 0)); };
const overlap = (a, b) => { if (a.size < 2 || b.size < 2) return 0; let n = 0; for (const w of a) if (b.has(w)) n++; return n / Math.min(a.size, b.size); };
const shares = (a, b) => a.some(x => b.includes(x));
// GUARDIE DEI FILI (correzione del 7/11/2026, caso T1: due messaggi Telegram su un guasto di venerdì notte avevano sostituito l'avviso del
// servizio sostitutivo T1 programmato per lunedì 9/11, perché i testi avevano abbastanza parole in comune).
//  · EVENTO FUTURO: un avviso che inizia più di 30 minuti dopo la pubblicazione di un messaggio non viene chiuso, sostituito né fuso da quel messaggio,
//    salvo riferimento esplicito: risposta Telegram, stessa pagina ACTV, oppure il messaggio parla dello stesso giorno in cui l'avviso inizia;
//  · CORRELAZIONE PRUDENTE: se un messaggio è collegabile a più avvisi, non si modifica nessuno (salvo un solo riferimento esplicito);
//  · DIREZIONE E TRATTO: «direzione X» e «nel tratto X - Y» diversi tra i due messaggi = eventi diversi; un ripristino limitato a una direzione o a
//    un tratto che l'avviso non dichiara è PARZIALE: l'avviso resta com'è (il messaggio compare da solo, come oggi le chiusure isolate);
//  · RIPRISTINO IN CORSO («torna progressivamente regolare», «graduale ripristino»): l'avviso collegato con certezza diventa «Ripristino in corso»
//    e termina PROGRESSIVE_MS dopo il messaggio se non arrivano altre comunicazioni (chiusura tecnica). Mai per i ripristini parziali.
//    Un messaggio successivo collegato decide in base al suo contenuto: ripristino completo = chiusura esplicita; nuovo «progressivamente» = nuova
//    scadenza da quel messaggio; nuovo disservizio = aggiornamento normale (il timer non vale più).
//  · Dato interno `closure` (non esce dall'API): 'esplicita' = chiuso da un messaggio di ripristino; 'tecnica' = fine per i PROGRESSIVE_MS;
//    'scadenza' = il ripristino in corso termina prima, alla fine già prevista dell'avviso.
// MODELLO DEGLI EVENTI (8/11/2026): ogni avviso appartiene a un evento (`ev`) che tiene le comunicazioni collegate con il loro ruolo e la certezza
// del collegamento ('esplicita' = risposta / pagina / data; 'regole' = un solo avviso compatibile), la cronologia e i collegamenti incerti (mai applicati).
//  · RIPRISTINO DI UNA PARTE DELLE LINEE («La Linea T2 riprende regolare» in un evento su 15, 9E, T2): l'evento resta aperto senza quelle linee;
//  · ANNULLAMENTO («annullato», «revocato») di un evento futuro citato esplicitamente: l'evento sparisce dagli avvisi (stato 'annullato');
//  · VARIAZIONE («rinviato», «posticipato», «prorogato»… con nuove date) di un evento citato esplicitamente: valgono le nuove date;
//    RINVIO senza nuova data («intervento rinviato»): l'evento in corso termina (chiusura 'rinviato').
const FUTURE_MARGIN_MS = 30 * 60e3;
const PROGRESSIVE_MS = 60 * 60e3;   // 60 min dalla pubblicazione del messaggio (scelta del 7/11/2026: soglia iniziale prudenziale, da verificare sul campo;
                                    // osservati 34-35 min tra guasto e ripristino, nessun dato sulla durata della fase progressiva)
const PROG_RE = /\b(?:progressivament\w*|gradual\w*|in via di|in fase di|in corso di)\b/;
const RETURN_RE = /\b(?:torn\w*|ritorn\w*|riprend\w*|ripres\w*|ripristin\w*|regolar\w*|normal\w*|riattiv\w*)\b/;
const CANCEL_RE = /\b(?:annullat\w*|revocat\w*|precettat\w*|confermat\w* come regolar\w*)\b/;   // «servizi confermati come regolari» (sciopero precettato, 29/10/2026)
// «✅ T1 regolare», «✅ linea T2 regolare», «linea 2 regolare» (manifestazione del 30/10/2026): la linea è di nuovo regolare
const REG_LINE_RE = /(?:^|[\s\u2705])(?:(?:la\s+)?linea\s+)?[a-z]{0,2}\d{1,3}(?:\.\d)?[a-z]{0,2}\s+(?:e\s+)?regolar[ei]\b/;
const DISRUPT_RE = /\b(?:deviat\w*|sospes\w*|chius[aeio]\b|interrott\w*|bloccat\w*|soppress\w*|ferm[ai]\b|ferm[io] per)/;
const LINE_TOK = /\b(?:linea|linee|tram|bus)\s+([a-z0-9][a-z0-9.]{0,5})(?![a-z0-9])/g;
const CHANGE_RE = /\b(?:rinviat\w*|rimandat\w*|differit\w*|posticipat\w*|anticipat\w*|prorogat\w*)\b/;   // non «spostata» (fermata spostata) né «modificato»: sono effetti, non nuove date
const GENERIC_TITLE = /^(?:\d+ )?(?:aggiornament\w*|ultim\w* aggiornament\w*|update|avviso|comunicazione|informazione)(?: \d.*)?$/;
const POSTPONE_RE = /\b(?:rinviat\w*|rimandat\w*|differit\w*)\b/;
const DIR_RE = /\bdirezione\s+([a-z][a-z' .]{1,40}?)(?=\s*(?:[,;:()\n]|\.(?:\s|$)|$|\s+(?:e|ed|con|dalle|alle|fino|da|per|il|la|i|le|viene|vengono|sono)\b))/g;
const SEG_RE = /\bnel tratto\s+(.{3,60}?)(?=\s+direzione\b|[,;:\n]|\.(?:\s|$)|$)/;
const textOf = it => noAccents((it.title + ' ' + String(it.text || '')).toLowerCase());
const dirOf = it => { const d = new Set([...textOf(it).matchAll(DIR_RE)].map(m => norm(m[1]))); return d.size === 1 ? [...d][0] : null; };   // più direzioni = nessuna in particolare
const segOf = it => { const m = SEG_RE.exec(textOf(it)); return m ? norm(m[1]) : null; };
const sameOrMissing = (a, b) => !a || !b || a === b;
const startsLater = (A, B) => A.from > B.published + FUTURE_MARGIN_MS;
// riferimento esplicito di B all'evento di A: risposta Telegram a un suo messaggio, stessa pagina ACTV, o lo stesso giorno di inizio di un evento futuro
function refOf(A, B) {
  if (B.replyTo && A.ev?.keys.has('tg:' + B.replyTo)) return 'risposta';
  if (A.url && A.url === B.url && !/\/\/(?:t|telegram)\.me\//.test(A.url)) return 'pagina';
  if (B.dated && B.from > B.published + FUTURE_MARGIN_MS && cal.romeYmd(B.from) === cal.romeYmd(A.from)) return 'data';
  // SCIOPERO annunciato con un messaggio senza data leggibile («🗓 venerdì 202026», 17/11/2026) prima di uno sciopero già noto entro 15 giorni
  if (!B.dated && A.dated && A.from > B.published && A.from - B.published < 15 * DAY && STRIKE_RE.test(textOf(A)) && STRIKE_RE.test(textOf(B))) return 'sciopero';
  // ... e i messaggi sullo sciopero nel giorno stesso (aggiornamenti «+++ aggiornamento 20/11 +++», corse aggiuntive) fino alla fine degli effetti
  if (A.dated && B.published >= A.from - 15 * DAY && B.published < A.to + 6 * 3600e3 && (!B.dated || cal.romeYmd(B.from) === cal.romeYmd(A.from))
    && STRIKE_RE.test(textOf(A)) && STRIKE_RE.test(textOf(B))) return 'sciopero';
  return null;
}
const STRIKE_RE = /\bsciopero\b/;
// fine dello sciopero prima del previsto: solo parole esplicite di revoca, annullamento, differimento, rinvio o precettazione
const STRIKE_STOP_RE = /\b(?:revoc\w*|annullat\w*|annullament\w*|differit\w*|differiment\w*|rinviat\w*|rinvio dello sciopero|precettat\w*|precettazion\w*|sospensione dello sciopero|sciopero (?:e |è )?(?:stato )?sospeso|confermat\w* come regolar\w*)\b/;
const STRIKE_UPD_RE = /\b(?:aggiornament\w*|aggiuntiv\w*|si aggiung\w*|effettuat\w*|soppress\w*|non garantit\w*|variazion\w*)\b/;
const isStrikeIt = it => !it.resolved && STRIKE_RE.test(textOf(it)) && classify(it).effect === 'strike';
// testo dell'aggiornamento Telegram senza l'intestazione ripetuta («⚠️ #muoversivenezia | SCIOPERO … 🗓 venerdì 20 novembre +++ aggiornamento +++»)
function strikeUpdText(A, B) {
  let t = String(B.text || '').replace(/\s+/g, ' ').trim();
  const title = String(B.title || '').trim();
  if (title && !STRIKE_RE.test(noAccents(title.toLowerCase())) && !GENERIC_TITLE.test(norm(title)) && title !== A.title) t = title + ' ' + t;
  t = t.replace(/^.*?\+{2,}\s*aggiornamento[^+]*\+{2,}\s*/i, '')
    .replace(/^(?:[#⚠️🗓📆🚍🚊⛴\s|]|muoversivenezia)*(?:sciopero[^🗓\n]{0,80})?/iu, '')
    .replace(/^🗓?\s*(?:luned|marted|mercoled|gioved|venerd|sabato|domenica)\w*\s+\d{1,2}\s+\w+\s+\d{4}\s*/iu, '').trim();
  if (t.length < 12) return null;
  const same = overlap(wordsOf({ title: '', text: t }), wordsOf(A));
  if (same >= 0.6) return null;                                            // stessa notizia ripetuta: nessun aggiornamento nuovo
  return { at: B.published, testo: t.length > 700 ? t.slice(0, 697) + '…' : t, url: safeUrl(B.tgUrl || B.url) || null };
}
const explicitRef = (A, B) => !!refOf(A, B);
// COSA RIPRISTINA il messaggio rispetto all'evento: si guardano solo le frasi di ripristino («la linea 4l riprende regolare. … le linee 9E, 15 deviate»)
//  'tutte' = l'intero evento · 'parte' = solo alcune delle sue linee (lk) · 'altre' = linee che l'evento non ha (collegamento incerto: nessuna modifica)
//  'misto' = nessuna linea indicata, ma nello stesso messaggio c'è un nuovo disservizio: non è una chiusura, vale come aggiornamento
function restoreScope(A, B) {
  const clauses = textOf(B).replace(/\bpeople[\s-]*mover\b/g, 'linea pm').split(/[.;:\n!]+|\s[-–]\s/).map(c => c.trim()).filter(Boolean);
  const isRet = c => CLOSE_RE.test(c) || REG_LINE_RE.test(c) || (RETURN_RE.test(c) && /regolar|normal/.test(c));
  const ret = clauses.filter(isRet), mixed = clauses.some(c => !isRet(c) && DISRUPT_RE.test(c));
  const names = new Map(A.lines.map(l => [String(l.n).toLowerCase(), l.s + ':' + l.n]));
  if (!names.size) return { kind: mixed ? 'misto' : 'tutte' };
  const hit = new Set(); let alien = false;
  for (const c of ret) {
    for (const [n, k] of names) if (new RegExp(`(?:^|[^a-z0-9.])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`).test(c)) hit.add(k);
    for (const m of c.matchAll(LINE_TOK)) if (/\d/.test(m[1]) && !names.has(m[1])) alien = true;
  }
  if (hit.size) return hit.size >= names.size ? { kind: 'tutte' } : { kind: 'parte', lk: [...hit] };
  return { kind: alien ? 'altre' : mixed ? 'misto' : 'tutte' };
}
function newEv(it) {
  return { id: it.id, head: it, keys: new Set([it.key]), chiusura: null, incerte: [],
    msgs: [{ key: it.key, url: it.tgUrl || it.url, fonte: it.source, pub: it.published, ruolo: 'origine', certezza: null }],
    hist: [{ at: it.published, azione: 'creato', msg: it.key }] };
}
function joinEv(ev, B, ruolo, certezza, azione) {
  ev.keys.add(B.key); ev.msgs.push({ key: B.key, url: B.tgUrl || B.url, fonte: B.source, pub: B.published, ruolo, certezza });
  ev.hist.push({ at: B.published, azione, msg: B.key, certezza }); B.ev = ev;
}
const removeLines = (A, lk) => { const rm = new Set(lk); A.lines = A.lines.filter(l => !rm.has(l.s + ':' + l.n)); A.lk = A.lines.map(l => l.s + ':' + l.n); };
function thread(items) {
  const list = items.filter(i => i.source !== 'auto').sort((a, b) => a.published - b.published);
  for (const it of list) { it.words = wordsOf(it); it.kinds = kindsOf(it); it.lk = it.lines.map(l => l.s + ':' + l.n); it.dir = dirOf(it); it.seg = segOf(it); if (!it.ev) it.ev = newEv(it); }
  for (let j = 0; j < list.length; j++) {
    const B = list[j]; if (B.drop) continue;
    const head = noAccents((B.title + ' ' + String(B.text).slice(0, 200)).toLowerCase());
    let restoring = PROG_RE.test(head) && RETURN_RE.test(head) && !(B.dated && B.from > B.published + 3600e3);
    const retWords = CLOSE_RE.test(head) || REG_LINE_RE.test(head);
    let closing = !restoring && retWords && !(B.dated && B.from > B.published + 3600e3);
    // ripristino completo secondo le regole, ma l'AI (certezza alta) legge altro: progressivo -> «ripristino in corso»; parziale -> l'evento resta aperto;
    // nessun ripristino (es. nuova sospensione) -> nessuna modifica all'evento. L'AI non dichiara mai da sola un ripristino.
    let aiStop = null;
    if (closing && B.ai?.certezza === 'alta') {
      if (B.ai.tipo === 'ripristino_progressivo') { closing = false; restoring = true; B.aiInfo?.campi.push('ripristino progressivo'); }
      else if (B.ai.tipo === 'ripristino_parziale') { B.aiPartial = true; B.aiInfo?.campi.push('ripristino parziale'); }
      else if (!['ripristino', 'revoca', 'informativa', 'altro'].includes(B.ai.tipo)) { closing = false; aiStop = 'ripristino non confermato dall\'interpretazione AI'; B.aiInfo?.campi.push('ripristino non confermato'); }
    }
    const schedRestore = !restoring && retWords && B.dated && B.from > B.published + 3600e3;   // «da inizio servizi del 27 ottobre … riprende il regolare servizio»
    if (closing) { B.resolved = true; B.to = B.published + 3600e3; B.from = Math.min(B.from, B.published); B.stops = []; B.stopNames = []; }   // anche senza un avviso precedente da chiudere: è una notizia di fine, non un problema in corso
    if (restoring) B.restoring = true;                                       // senza avviso collegato resta un messaggio a sé, con la sua durata
    // avvisi collegabili: la risposta Telegram è sempre un riferimento certo; altrimenti stesse regole di somiglianza di prima, più le guardie
    const cands = [];
    for (let i = j - 1; i >= 0; i--) {
      const A = list[i]; if (A.drop || A.to <= B.published || A.published > B.published) continue;
      const ref = refOf(A, B);
      if (ref === 'risposta') { cands.push({ A, ov: overlap(A.words, B.words), ref }); continue; }
      const ov = overlap(A.words, B.words), sameKind = [...A.kinds].some(k => B.kinds.has(k)), common = shares(A.lk, B.lk) || shares(A.stops, B.stops);
      const longA = A.dated && A.to - A.from > DAY;
      const related = ref === 'pagina' || ov >= 0.6 || (!longA && ((sameKind && (common || ov >= 0.3)) || (common && ov >= 0.3))) || (ref === 'data' && sameKind && CANCEL_RE.test(textOf(B))) || ((ref === 'data' || ref === 'sciopero') && STRIKE_RE.test(textOf(A)) && STRIKE_RE.test(textOf(B)));   // annullamento dello stesso tipo di evento per lo stesso giorno («sciopero del 30 ottobre … servizi regolari»)
      if (!related) continue;
      if (ref !== 'pagina' && B.ai?.relazioni.some(r => r.tipo === 'indipendente' && A.ev.keys.has(r.id))) { B.aiInfo?.campi.push('evento indipendente da ' + A.key); continue; }   // somiglianza di parole, ma per l'AI è un altro evento
      if (startsLater(A, B) && !ref) continue;                               // un evento programmato futuro non si tocca senza riferimento esplicito
      if (!sameOrMissing(A.dir, B.dir) || !sameOrMissing(A.seg, B.seg)) continue;   // altra direzione o altro tratto: altro evento
      cands.push({ A, ov, ref });
    }
    let targets = cands;
    const replies = cands.filter(c => c.ref === 'risposta');
    if (replies.length) targets = [replies.find(c => c.A === c.A.ev.head) || replies[0]];   // la risposta vale per l'evento, rappresentato dal suo avviso attuale
    else if (cands.length > 1) {                                             // nel dubbio non si modifica nulla
      const refs = cands.filter(c => c.ref); targets = refs.length === 1 ? refs : [];
      if (!targets.length && B.ai) {                                         // più candidati senza riferimento esplicito: decide l'AI se indica uno solo di essi
        const rel = B.ai.relazioni.filter(r => ['aggiorna', 'ripristina', 'revoca', 'rettifica'].includes(r.tipo));
        const hit = cands.filter(c => rel.some(r => c.A.ev.keys.has(r.id)));
        if (hit.length === 1) { targets = [{ ...hit[0], ai: true }]; B.aiInfo?.campi.push('evento scelto tra ' + cands.length); }
      }
      if (!targets.length) B.ev.incerte.push({ msg: B.key, candidati: cands.map(c => c.A.ev.id) });
    }
    if (aiStop && targets.length) { B.ev.incerte.push({ msg: B.key, candidati: targets.map(c => c.A.ev.id), motivo: aiStop }); targets = []; }
    for (const { A, ov, ref, ai } of targets) {
      const ev = A.ev, certezza = ref ? 'esplicita' : ai ? 'regole+ai' : 'regole';
      if (GENERIC_TITLE.test(norm(B.title)) && !GENERIC_TITLE.test(norm(A.title))) B.title = A.title;   // «aggiornamento:», «+++ AGGIORNAMENTO +++»: vale il titolo dell'evento
      const future = A.from > B.published;
      // ANNULLAMENTO di un evento futuro citato esplicitamente
      if (future && ref && CANCEL_RE.test(textOf(B))) {
        A.drop = true; ev.chiusura = 'annullato'; joinEv(ev, B, 'annullamento', certezza, 'annullato');
        B.resolved = true; B.to = B.published + 3600e3; B.from = Math.min(B.from, B.published); B.stops = []; B.stopNames = []; if (!B.lines.length) B.lines = A.lines;
        continue;
      }
      // VARIAZIONE DI DATE di un evento citato esplicitamente («rinviato a…», «prorogata fino al…»)
      if (ref && B.dated && CHANGE_RE.test(head) && (B.from !== A.from || B.to !== A.to) && !closing && !restoring) {
        if (!B.lines.length && A.lines.length) { B.lines = A.lines; B.lk = A.lk; }
        if (!B.stops.length && A.stops.length) { B.stops = A.stops; B.stopNames = A.stopNames; }
        B.updated = (B.updated || 0) + 1 + (A.updated || 0); A.drop = true; ev.head = B; ev.chiusura = null; joinEv(ev, B, 'variazione', certezza, 'date modificate');
        continue;
      }
      // RIPRISTINO PROGRAMMATO di un evento citato esplicitamente: l'evento termina alla data indicata (il messaggio resta come avviso a sé)
      if (ref && schedRestore && !CANCEL_RE.test(textOf(B))) {
        A.to = Math.max(A.from, Math.min(A.to, B.from)); ev.chiusura = 'esplicita'; B.drop = true;   // l'avviso mostra già la fine; il messaggio non diventa un nuovo avviso
        joinEv(ev, B, 'ripristino programmato', certezza, `fine prevista ${cal.romeYmd(B.from)}`);
        continue;
      }
      // RINVIO senza nuova data: l'evento termina
      if (ref && !B.dated && POSTPONE_RE.test(head)) {
        A.to = Math.max(Math.min(A.to, B.published), A.from); ev.chiusura = 'rinviato'; if (A.from > B.published) A.drop = true;
        joinEv(ev, B, 'rinvio', certezza, 'rinviato');
        B.resolved = true; B.to = B.published + 3600e3; B.from = Math.min(B.from, B.published); B.stops = []; B.stopNames = []; if (!B.lines.length) B.lines = A.lines;
        continue;
      }
      // SCIOPERO: i messaggi Telegram successivi (aggiornamenti sulle corse effettuate o soppresse, risposte, ripetizioni) restano DENTRO l'evento:
      // l'avviso principale (pagina ACTV, fasce garantite, link) non viene mai sostituito; si nasconde solo per revoca o differimento espliciti.
      if (B.source === 'telegram' && isStrikeIt(A)) {
        if (STRIKE_STOP_RE.test(textOf(B))) {
          A.to = Math.max(Math.min(A.to, B.published), A.from); A.closure = 'esplicita'; ev.chiusura = 'revocato'; A.drop = true;
          B.resolved = true; B.to = B.published + 3600e3; B.from = Math.min(B.from, B.published); B.stops = []; B.stopNames = []; if (!B.lines.length) B.lines = A.lines;
          joinEv(ev, B, 'revoca', certezza, 'sciopero revocato o differito');
          continue;
        }
        if (A.source !== 'telegram') A.source = 'both';
        A.tgUrl = B.tgUrl || A.tgUrl;
        if (!A.fasce?.length && B.fasce?.length) A.fasce = B.fasce;
        if (B.xl) A.xl = [...new Set([...(A.xl || []), ...B.xl])].slice(0, 4);
        // annuncio ripetuto prima del giorno (fasce garantite) = stessa notizia; dal giorno dello sciopero, o con parole di aggiornamento, è un aggiornamento
        const isUpd = ref === 'risposta' || B.published >= A.from - STRIKE_PRE_MS || STRIKE_UPD_RE.test(textOf(B));
        const upd = isUpd ? strikeUpdText(A, B) : null;
        if (upd) { A.upd = [...(A.upd || []).filter(u => u.url !== upd.url), upd].slice(-6); A.updated = (A.updated || 0) + 1; }
        B.drop = true; B.resolved = undefined;
        joinEv(ev, B, upd ? 'aggiornamento' : 'stessa notizia', certezza, upd ? 'aggiornamento dello sciopero' : 'stessa notizia su Telegram');
        break;
      }
      if (closing || restoring) {
        // ripristino PARZIALE: una direzione o un tratto che l'avviso non dichiara (l'avviso resta invariato) ...
        if ((B.dir && !A.dir) || (B.seg && !A.seg) || (closing && B.aiPartial)) { B.partial = true; joinEv(ev, B, 'ripristino parziale', certezza, 'ripristino parziale (direzione o tratto): evento ancora aperto'); continue; }
        // ... o solo alcune delle linee dell'evento (le altre restano)
        const scope = restoreScope(A, B);
        if (scope.kind === 'altre') { B.ev.incerte.push({ msg: B.key, candidati: [ev.id], motivo: 'linee diverse' }); continue; }
        if (scope.kind === 'parte') { removeLines(A, scope.lk); joinEv(ev, B, 'ripristino parziale', certezza, `ripristino delle linee ${scope.lk.map(k => k.split(':')[1]).join(', ')}: evento ancora aperto`); continue; }
        if (scope.kind === 'misto') { B.resolved = undefined; B.restoring = undefined; B.to = B.published + UNDATED_TG_MS; B.closure = undefined; }   // ripristino e nuovo disservizio insieme: è un aggiornamento
      }
      if (closing && B.resolved) {                                          // fine dell'evento: chiude il precedente
        A.to = Math.max(Math.min(A.to, B.published), A.from); A.closure = 'esplicita'; ev.chiusura = 'esplicita'; if (A.from > B.published) A.drop = true;
        B.resolved = true; B.to = B.published + 3600e3; B.from = Math.min(B.from, B.published); B.stops = []; B.stopNames = [];
        if (!B.lines.length) B.lines = A.lines;
        joinEv(ev, B, 'ripristino completo', certezza, 'chiuso (ripristino comunicato)');
        continue;
      }
      if (restoring && B.restoring) {                                       // ripristino in corso: sostituisce l'avviso e termina dopo PROGRESSIVE_MS
        // nuovo «progressivamente» su un ripristino già in corso: la scadenza riparte da questo messaggio (nuova comunicazione ACTV, non un rinnovo automatico)
        B.from = Math.min(A.from, B.from); B.to = A.restoring ? B.published + PROGRESSIVE_MS : Math.min(Math.max(A.to, B.published), B.published + PROGRESSIVE_MS);
        B.closure = B.to === B.published + PROGRESSIVE_MS ? 'tecnica' : 'scadenza';
        B.dated = A.dated; B.open = false; B.untilEnd = undefined;
        if (!B.lines.length && A.lines.length) { B.lines = A.lines; B.lk = A.lk; }
        if (!B.stops.length && A.stops.length) { B.stops = A.stops; B.stopNames = A.stopNames; }
        B.updated = (B.updated || 0) + 1 + (A.updated || 0); A.drop = true; ev.head = B;
        joinEv(ev, B, 'ripristino in corso', certezza, `ripristino in corso: chiusura tecnica alle ${hhmm(B.to)} senza altre comunicazioni`);
        continue;
      }
      if (A.source !== 'telegram' && B.source === 'telegram' && (ov >= 0.5 || ((ref === 'data' || ref === 'sciopero') && STRIKE_RE.test(textOf(A)) && !CANCEL_RE.test(textOf(B))))) { A.source = 'both'; A.tgUrl = A.tgUrl || B.tgUrl; B.drop = true; if (!A.fasce?.length && B.fasce?.length) A.fasce = B.fasce; if (B.xl) A.xl = [...new Set([...(A.xl || []), ...B.xl])].slice(0, 4); joinEv(ev, B, 'stessa notizia', certezza, 'stessa notizia su Telegram'); break; }   // stessa notizia del sito
      // aggiornamento: B sostituisce A
      if (!B.dated && A.dated) { B.from = Math.min(A.from, B.from); B.to = Math.max(A.to, B.to); B.dated = true; B.open = A.open; B.untilEnd = A.untilEnd; }
      if (!B.lines.length && A.lines.length) { B.lines = A.lines; B.lk = A.lk; }
      if (!B.stops.length && A.stops.length) { B.stops = A.stops; B.stopNames = A.stopNames; }
      if (!B.water && A.water) B.water = A.water;
      if (A.upd) B.upd = [...A.upd, ...(B.upd || [])].slice(-6);
      if (!B.fasce?.length && A.fasce?.length) B.fasce = A.fasce;
      if (A.xl) B.xl = [...new Set([...(B.xl || []), ...A.xl])].slice(0, 4);
      if (!B.tgUrl && A.tgUrl) B.tgUrl = A.tgUrl;
      B.updated = (B.updated || 0) + 1 + (A.updated || 0); A.drop = true; ev.head = B; ev.chiusura = null;
      joinEv(ev, B, 'aggiornamento', certezza, 'aggiornato');
    }
  }
  for (const it of list) { delete it.words; delete it.kinds; delete it.lk; delete it.partial; delete it.aiPartial; }
}

// ---------------------------------------------------------------------------------------------------------------------
// EFFETTO E GRAVITÀ (modello degli avvisi GTFS-Realtime: effect + severity_level; linee guida MobilityData / Google Transit):
// ogni avviso dichiara COSA succede (sospeso, deviazione, ritardi…) e quanto pesa: grave (servizio assente), attenzione, informativo.
// Gli informativi (servizi aggiuntivi, nuovi orari, risolti) non mettono il triangolo su mappa, fermate e mezzi; l'elenco è ordinato per gravità.
// ---------------------------------------------------------------------------------------------------------------------
const EFFECTS = [
  ['strike', 'Sciopero', 'warning', /\bsciopero\b/],
  ['water', 'Acqua alta', 'warning', /acqua alta|alta marea/],
  ['no_service', 'Sospeso', 'severe', /\b(?:sospes[oaie]|soppress[oaie]|interrott[oaie]|non (?:effettua|ferma|fermano|transita|transitano|svolge|attiv[oaie])|chius[oaie] (?:al transito|la fermata|il pontile)|(?:rimarr\w*|rest\w*|sar[aà]|verr[aà]) chius[oaie])\b/],
  ['detour', 'Deviazione', 'warning', /\b(?:deviat[oaie]|deviazion\w*|percorso alternativo|percors[oi] modificat[oi])\b/],
  ['stop_moved', 'Fermata spostata', 'warning', /\b(?:fermat[ae]|pontil[ei]|capolinea) (?:provvisori[oae]|spostat[oae]|trasferit[oae])|(?:spostat[oae]|trasferit[oae]) (?:la|il|i|le) (?:fermat|pontil|capolinea)/],
  ['delays', 'Ritardi', 'warning', /\b(?:ritard\w*|rallentament\w*|traffico intenso|code)\b/],
  ['reduced', 'Servizio ridotto', 'warning', /\b(?:ridott[oaie]|limitat[oaie]|riduzion\w*|frequenz\w* ridott\w*)\b/],
  ['additional', 'Servizio aggiuntivo', 'info', /\b(?:potenziat\w*|aggiuntiv[oaie]|corse supplementari|rinforz\w*)\b/],
  ['modified', 'Servizio modificato', 'info', /\b(?:modific\w*|variazion\w*|nuovi orari|orari)\b/]
];
function classify(it) {
  if (it.resolved) return { effect: 'resolved', effectLabel: 'Risolto', severity: 'info' };
  if (it.restoring) return { effect: 'restoring', effectLabel: 'Ripristino in corso', severity: 'warning' };   // ripristino progressivo: non ancora regolare
  const s = noAccents((it.title + ' ' + String(it.fx ?? it.text).slice(0, 600)).toLowerCase());
  if (it.water) { const lv = it.water.level; return { effect: 'water', effectLabel: 'Acqua alta', severity: lv > 140 ? 'severe' : 'warning' }; }
  if (it.fog) return { effect: 'fog', effectLabel: 'Visibilità ridotta', severity: 'warning' };
  // SINGOLE CORSE («la corsa delle 7:26 da Altinia per Gritti è soppressa», «la corsa delle 15:20 … posticipata»): riguardano quella partenza, non
  // la linea. Un elenco di modifiche d'orario con una corsa soppressa non è una linea «Sospesa» (avvisi del 6/11/2026: «Automobilistico: modifiche ai servizi»).
  const RUN = /\b(?:la|una|l['’]ultima|la prima)\s+(?:corsa|partenza)\b[^.;]{0,140}?\b(?:soppress|cancellat|annullat|posticipat|anticipat|ritardat)\w*/g;
  const runs = s.match(RUN) || [], s2 = s.replace(RUN, ' ');
  let e = EFFECTS.find(([, , , re]) => re.test(s2)) || null;
  if (runs.length && (!e || e[0] === 'other')) e = runs.some(r => /soppress|cancellat|annullat/.test(r)) ? ['reduced', 'Corse soppresse', 'warning'] : ['delays', 'Corsa in ritardo', 'warning'];
  e ||= ['other', 'Avviso', 'warning'];
  if (e[0] === 'other' && it.aiEffect) e = EFFECTS.find(x => x[0] === it.aiEffect) || e;   // effetto non riconosciuto dalle regole: quello dell'interpretazione AI validata
  // fermata o capolinea SPOSTATO («è sospeso il capolinea… capolinea provvisorio alla fermata…», «la fermata C3 viene spostata avanti di 50 m»):
  // la linea passa, cambia il punto. Resta «Sospeso» se è sospesa la linea, o se la fermata è chiusa senza un punto sostitutivo indicato.
  const moved = /\b(?:fermat[ae]|pontil[ei]|capolinea|approd[oi])\b[^.;]{0,70}?\b(?:spostat[oaie]|trasferit[oaie]|provvisori[oaie])\b|\b(?:capolinea|fermat[ae]|pontil[ei]) provvisori/;
  const lineOff = /\b(?:sospes[oaie]|soppress[oaie]|interrott[oaie])\s+(?:la|le|il|i)\s+(?:linea|linee|servizio|servizi|corsa|corse|tram|collegament)|\b(?:linea|linee|servizio|tram)\b[^.;]{0,40}\b(?:sospes|soppress|interrott)/;
  if (moved.test(s) && (e[0] === 'other' || e[0] === 'modified' || e[0] === 'detour' || (e[0] === 'no_service' && !lineOff.test(s)))) e = EFFECTS.find(x => x[0] === 'stop_moved');
  return { effect: e[0], effectLabel: e[1], severity: it.general && e[2] !== 'severe' ? 'info' : e[2] };
}
const SEV = { severe: 0, warning: 1, info: 2 };
// AMBITO «fermate» (propagazione, v33.1): sospensione o spostamento di uno o più pontili/fermate senza che la linea sia sospesa («sospesa la fermata di
// Crea», «l'approdo di San Basilio sarà sospeso»): l'avviso vale su quelle fermate e sulle corse e soluzioni che le usano, non su tutte le fermate della linea.
const STOP_OFF = /\b(?:sospes\w*|soppress\w*|chius[oaie]|spostat\w*|anticipat\w*|posticipat\w*|trasferit\w*)\s+(?:la |il |l['’] ?|i |le )?(?:fermat\w*|approd\w*|pontil\w*|impiant\w*|capolinea)|\b(?:fermat\w*|approd\w*|pontil\w*|impiant\w*|capolinea)\b[^.;\n]{0,60}?\b(?:sospes\w*|soppress\w*|spostat\w*|anticipat\w*|posticipat\w*|chius[oaie]|trasferit\w*)/;
const LINE_OFF = /\b(?:sospes[oaie]|soppress[oaie]|interrott[oaie])\s+(?:la|le|il|i)\s+(?:linea|linee|servizio|servizi|corsa|corse|tram|collegament\w*)|\b(?:linea|linee|tram)\s+[A-Z0-9.]{1,6}\s+(?:è |e |sono |viene |vengono )?(?:sospes|soppress|interrott)/;
function ambitoOf(it, cl) {
  if (!it.stops?.length || !['no_service', 'stop_moved'].includes(cl.effect)) return null;
  const s = noAccents((it.title + ' ' + String(it.fx ?? it.text).slice(0, 600)).toLowerCase());
  return (cl.effect === 'stop_moved' || STOP_OFF.test(s)) && !LINE_OFF.test(s) ? 'fermate' : null;
}

// DATA DI PUBBLICAZIONE IN TESTA ALLA PAGINA (avvisi del 6/11/2026): le pagine ACTV hanno, sotto il titolo, la data della notizia
// («Tram: servizio sostitutivo linea T1 · 6 Novembre 2026 · AVM/Actv informa che, lunedì 9 novembre…»). Non è una data dell'evento: letta
// come tale, faceva iniziare l'avviso il giorno della pubblicazione (T1 sostituito da bus «in corso» tre giorni prima). Si toglie se è proprio
// all'inizio (dopo il titolo) e coincide con il giorno di pubblicazione (±1 giorno).
function dropPubDate(body, title, pubMs) {
  let b = String(body || ''), head = '';
  const ti = title ? b.indexOf(title) : -1;
  if (ti >= 0 && ti < 40) { head = b.slice(0, ti + title.length); b = b.slice(ti + title.length); }
  const m = new RegExp(`^\\s*(?:(?:${WD})\\s*,?\\s*)?(\\d{1,2})\\s+${MON_RE}\\s+(\\d{4})\\b\\s*[,.\\-–—|]?`, 'i').exec(noAccents(b.slice(0, 80)));
  if (!m) return String(body || '');
  const at = romeMs(+m[3], MONTHS[m[2].toLowerCase().slice(0, 3)], +m[1]);
  if (Math.abs(at - romeMs(...cal.romeYmd(pubMs).match(/^(\d{4})(\d{2})(\d{2})$/).slice(1).map(Number))) > DAY + 3600e3) return String(body || '');
  return head + '\n' + b.slice(m[0].length).replace(/^\s+/, '');
}

// NOTIZIE CHE NON SONO AVVISI DI SERVIZIO (avvisi del 6/11/2026: «Actv, chiusa la prima fase delle selezioni per il personale» mostrata tra
// gli avvisi attivi per un mese): selezioni, bandi, concorsi, bilanci, nomine, premi. Escluse solo se non citano linee né fermate né effetti sul servizio.
const PARK_FULL = /\b(?:park|parcheggio|autorimessa)\b[^\n]{0,40}\b(?:temporaneamente )?al completo\b/;
// NOTIZIE STAMPA (aggressioni, solidarietà, report): non sono avvisi anche se citano la linea su cui è successo il fatto (8E, 17/11/2026)
const PRESS = /\b(?:aggredit\w*|aggression\w*|solidariet\w*|condann\w*|nota stampa|report di sostenibilit\w*|videosorveglianza|customer satisfaction|lavora con noi)\b/;
const NOT_SERVICE = /\b(?:selezion[ei]|bando|bandi|concors[oi]|candidat[oi]|assunzion[ei]|curricul\w*|bilancio|nomin[ae]|premi(?:o|azione)|intervista|convegno|conferenza stampa|comunicato stampa)\b/;

// COMUNICAZIONI IN USO: archivio (avvisi-archivio.js) + fonti in diretta. Per lo stesso id vale la lettura in diretta (più recente); l'archivio
// completa ciò che le pagine pubbliche non mostrano più. La pagina ACTV dell'archivio (riletta dal workflow nei primi giorni) ha la precedenza.
function sources() {
  const rss = new Map(), tg = new Map(), pages = new Map(), ver = new Map();
  for (const [id, e] of archivio.records()) {
    const r = e.last; ver.set(id, e.versions);
    if (r.src === 'rss') {
      const url = safeUrl(r.url); if (!url || !r.title) continue;
      rss.set(id, { key: id, title: String(r.title).slice(0, 200), url, text: String(r.text || ''), pubMs: r.pub, hash: r.hash, rec: r });
      if (r.page) pages.set(url, String(r.page).slice(0, 6000));
    } else {
      const n = +String(id).slice(3); if (!Number.isFinite(n)) continue;
      tg.set(id, { key: id, id: n, text: String(r.text || ''), links: (r.links || []).map(safeUrl).filter(Boolean), pubMs: r.pub, url: SRC.tgBase + n, ...(r.replyTo ? { replyTo: +r.replyTo } : {}), hash: r.hash, rec: r });
    }
  }
  for (const r of ST.rss) rss.set(r.key, r);
  for (const [u, t] of ST.pages) if (!pages.has(u)) pages.set(u, t);
  for (const m of ST.tg) tg.set(m.key, m);
  // impronta del testo come nell'archivio (avvisi-archivio.recordOf): l'interpretazione AI vale solo per la versione del testo che ha letto
  for (const r of rss.values()) if (!r.rec) { const rec = archivio.recordOf('rss', r, pages.get(r.url) || null, 0); r.hash = rec.hash; r.rec = rec; }
  for (const m of tg.values()) if (!m.rec) { const rec = archivio.recordOf('tg', m, null, 0); m.hash = rec.hash; m.rec = rec; }
  return { rss: [...rss.values()].sort((a, b) => b.pubMs - a.pubMs), tg: [...tg.values()].sort((a, b) => a.id - b.id), pages, ver };
}

// INTERPRETAZIONE di ogni comunicazione (date, linee, fermate) calcolata una volta sola per testo e versione dei GTFS: l'archivio non si rielabora
// a ogni richiesta. Si restituisce sempre una copia (i fili e l'acqua alta modificano gli avvisi).
const MEMO = { ctx: null, map: new Map() };
function interp(ctx, kind, key, content, fn) {
  if (MEMO.ctx !== ctx) { MEMO.ctx = ctx; MEMO.map.clear(); }
  const k = kind + '|' + key + '|' + crypto.createHash('sha1').update(content).digest('hex');
  let v = MEMO.map.get(k); if (!v) { if (MEMO.map.size > 20000) MEMO.map.clear(); v = fn(); MEMO.map.set(k, v); }
  return structuredClone(v);
}
const WINDOW_MS = 90 * DAY;   // per gli avvisi in elenco bastano le comunicazioni recenti o ancora valide (l'archivio completo serve al modello degli eventi)

// Comunicazioni -> avvisi collegati in eventi (fili). window: solo comunicazioni utili all'elenco di adesso.
// INTERPRETAZIONE AI GIÀ PRONTA (avvisi-ai.js, ramo archivio-avvisi): si usa solo se riguarda questa versione del testo e supera la validazione
// (dati citati nel testo, linee esistenti, certezza non bassa). Cosa può cambiare, e solo in queste direzioni:
//  · linee: servizio corretto per lo stesso numero (2 bus -> 2 vaporetto) e linee citate che le regole non hanno trovato; le altre linee delle regole restano;
//  · fermate: tolte quelle dell'altro servizio quando le linee sono tutte di un servizio;
//  · effetto: solo se le regole non lo riconoscono («Avviso» generico);
//  · periodo: solo se le regole non trovano date.
// Collegamenti tra comunicazioni e ripristini: vedi thread() (l'AI sceglie o blocca, non crea). Interpretazione assente o scartata: solo regole.
function applyAi(it, src, ctx) {
  const row = src?.hash && archivio.aiRecords().get(it.key + '|' + src.hash); if (!row) return;
  const v = aiv.validate(row.ai, { ...src.rec, id: it.key }, ctx?.known ? ctx : null, row.candidati || []);
  it.aiInfo = { modello: row.modello, esito: v.ok ? 'usata' : 'scartata', certezza: v.certezza, tipo: v.tipo, campi: [], scarti: v.scarti.slice(0, 8) };
  if (!v.ok) return;
  it.ai = v;
  const key = l => l.s + ':' + l.n, before = it.lines.map(key).join(',');
  if (!it.water && v.tipo !== 'sciopero') {
    const one = v.servizio === 'navigazione' ? 'nav' : v.servizio === 'automobilistico' ? 'aut' : null;
    const known = ctx?.known, aiNums = new Set(v.linee.map(l => String(l.n).toUpperCase()));
    const lines = new Map(v.linee.map(l => [key(l), l]));
    for (const l of it.lines) {
      const N = String(l.n).toUpperCase();
      if (aiNums.has(N)) continue;                                           // stesso numero: vale il servizio indicato dall'AI (citato nel testo)
      if (one && l.s !== one) { const alt = known?.get(N)?.find(x => x.s === one); if (alt) { lines.set(one + ':' + alt.n, { n: alt.n, s: one, c: alt.c || null }); continue; } }
      lines.set(key(l), l);
    }
    it.lines = [...lines.values()];
    if (it.lines.map(key).join(',') !== before) it.aiInfo.campi.push('linee');
    const svc = new Set(it.lines.map(l => l.s));
    if (svc.size === 1 && it.stops.some(id => !svc.has(String(id).split(':')[0]))) {
      it.stops = it.stops.filter(id => svc.has(String(id).split(':')[0])); it.stopNames = (it.stopNames || []).filter(x => !x.s || svc.has(x.s)); it.aiInfo.campi.push('fermate');
    }
  }
  if (v.effetto && v.certezza !== 'bassa') it.aiEffect = v.effetto;
  if (!it.dated && v.periodo) { it.from = v.periodo.from; it.to = v.periodo.to; it.dated = true; it.open = false; it.aiInfo.campi.push('periodo'); }
}
// TESTI LEGGIBILI (solo ciò che si mostra; date, linee e fermate si ricavano sempre dal testo originale):
//  · titoli del sito ACTV tutti in maiuscolo → «Mestre - Chiusura di via Pio X: Ulteriore proroga lavori» (iniziali di frase, sigle, numeri romani,
//    codici di linea, nomi dopo via/piazza/San…, località note dai nomi delle fermate);
//  · testi Telegram senza emoji e senza indirizzi web scritti per intero (il link resta in «Leggi l'avviso completo»).
const SIGLE = new Set(['actv', 'avm', 'fs', 'sfmr', 'mose', 'ztl', 'atvo', 'ulss', 'tpl', 'pm', 'ss', 'sr', 'sp']);
const DOPO = /^(?:via|viale|piazza|piazzale|p\.le|calle|campo|campiello|corso|ponte|riva|fondamenta|fondamente|f\.te|stazione|san|santa|santo|sant'|s\.|rio|salizada|ramo|isola|lungomare|largo)$/;
let luoghiMemo = null;
function luoghi(ctx) {
  if (luoghiMemo && luoghiMemo.src === ctx.byName) return luoghiMemo.set;
  const set = new Set();
  for (const k of ctx.byName?.keys?.() || []) { const w = String(k).split(' ')[0]; if (w.length >= 4 && !STOPW.has(w) && !DOPO.test(w)) set.add(w); }
  luoghiMemo = { src: ctx.byName, set }; return set;
}
function titoloLeggibile(t, ctx = {}) {
  const lettere = String(t).replace(/[^\p{L}]/gu, ''); if (lettere.length < 8 || lettere !== lettere.toUpperCase()) return t;
  const L = luoghi(ctx); let inizio = true, dopo = false;
  return String(t).toLowerCase().split(/(\s+)/).map(w => {
    if (/^\s+$/.test(w)) return w;
    const core = w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}.']+$/gu, ''), base = noAccents(core.replace(/['.]+$/, ''));
    let out = w;
    if (/\d/.test(core) && core.length <= 5) out = w.toUpperCase();                                   // T1, 2E, N1
    else if (/^[ivxlc]{1,4}$/.test(core) && /^(?:i{1,3}|iv|v|vi{1,3}|ix|x{1,3}|xi{1,3}|xiv|xv|xx|l|c)$/.test(core)) out = w.toUpperCase();   // Pio X, IV Novembre
    else if (SIGLE.has(base)) out = w.toUpperCase();
    else if (inizio || dopo || L.has(base)) out = w.replace(/\p{L}/u, c => c.toUpperCase());
    dopo = DOPO.test(core); inizio = /[:\-–—|.!?]$/.test(w) || /^[\-–—|:]$/.test(w);
    return out;
  }).join('');
}
const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u{1F1E6}-\u{1F1FF}]/gu;
const testoLeggibile = t => String(t).replace(EMOJI, ' ').replace(/\s*(?:(?:per\s+)?(?:tutte\s+le\s+|maggiori\s+)?info(?:rmazioni)?\s*[:.]?\s*)?https?:\/\/\S+/gi, '')
  .replace(/[ \t]{2,}/g, ' ').replace(/\s+([,.;:])/g, '$1').trim();

// PROMEMORIA DI UN ALTRO AVVISO («Si ricorda che dal 17 al 30 novembre è sospesa la fermata di S. Maria del Giglio»): date, linee e fermate
// di quella frase sono di un'altra comunicazione (che ha il suo avviso). Tolta per le date e le linee, se resta almeno una data.
const PROM_RE = /(^|\n|[.!?;]\s+)((?:si (?:ricorda|rammenta)|(?:vi )?ricordiamo)\b[^\n]*?)(?=[.!?](?:\s|$)|\n|$)/gi;
// DATE SOLO DALLE FRASI CHE DESCRIVONO LA MODIFICA: senza promemoria («si ricorda che…», «🚏 da martedì 17 (fino al 30) è sospeso…» ripetuto in un
// avviso di un altro evento) né frasi di alternativa («in alternativa…», «sarà possibile utilizzare…»), se resta almeno una data.
const DATE_RE = new RegExp(`\\d{1,2}\\s+${MON_RE}`, 'i');
const RICORDA_TG = /(^|\n)[^\S\n]*(?:\u{1F68F}|si ricorda|ricordiamo)[^\n]*\(\s*fino al[^\n]*\n?/giu;
function soloModifica(t) {
  let out = senzaPromemoria(String(t));
  const tg = out.replace(RICORDA_TG, '$1'); if (tg !== out && DATE_RE.test(tg)) out = tg;
  const rs = altRanges(out); if (!rs.length) return out;
  let cut = '', k = 0; for (const [a, b] of rs) { cut += out.slice(k, a); k = b; } cut += out.slice(k);
  return DATE_RE.test(cut) ? cut : out;
}
function senzaPromemoria(t) {
  const out = String(t).replace(PROM_RE, '$1');
  return out !== t && new RegExp(`\\d{1,2}\\s+${MON_RE}`, 'i').test(out) ? out : t;
}
// STESSA PAGINA ACTV CON INDIRIZZO ALLUNGATO: cambiando il titolo ACTV allunga l'indirizzo («…trasporto-pubblico» → «…trasporto-pubblico-e-mobilita»),
// l'RSS resta con il vecchio e Telegram usa il nuovo. Stessa pagina se un nome è l'inizio dell'altro seguito da «-» (almeno 25 caratteri in comune).
function stessaPagina(a, b) {
  const sl = u => { try { const x = new URL(u); return OK_HOSTS.has(x.hostname) && /^\/it\/content\//.test(x.pathname) ? x.pathname.slice(12).replace(/\/$/, '') : null; } catch { return null; } };
  const A = sl(a), B = sl(b); if (!A || !B || A === B) return A != null && A === B;
  const [s1, s2] = A.length < B.length ? [A, B] : [B, A];
  return s1.length >= 25 && s2.startsWith(s1 + '-');
}

function prepare(now, { window = true } = {}) {
  const ctx = ST.ctx() || {}, items = [], byUrl = new Map(), src = sources();
  const keep = it => !window || it.published >= now - WINDOW_MS || it.to >= now - 7 * DAY;
  for (const r of src.rss) {
    const body = dropPubDate(src.pages.get(r.url) || r.text, r.title, r.pubMs), corpo = senzaPromemoria(body), full = r.title + '\n' + soloModifica(corpo);
    const it = { key: r.key, id: idOf(r.key), source: 'actv', title: r.title, text: short(body.replace(r.title, '').trim() || r.text, 700), url: r.url, published: r.pubMs,
      ...(corpo !== body ? { fx: short(corpo.replace(r.title, '').trim(), 700) } : {}),   // effetto senza i promemoria («Si ricorda che … è sospesa la fermata di S. Maria del Giglio»)
      ...interp(ctx, 'rss', r.key, full + '|' + r.pubMs, () => ({ ...strikeDay(r.title, r.pubMs, parseValidity(full, r.pubMs, 'rss', ctx)), ...analyze(r.title, corpo, ctx) })) };
    if (!keep(it)) continue;
    applyAi(it, r, ctx); addStrikeInfo(it, body);
    items.push(it); byUrl.set(r.url, it);
  }
  const reposts = new Map();   // testo normalizzato -> avviso: lo stesso messaggio ripubblicato giorni dopo (Madonna della Salute, 16 e 19/11/2026) non è un avviso nuovo
  for (const m0 of src.tg) {
    const m = { ...m0, text: String(m0.text || '').replace(/(^|\s)\?{1,4}(?=\s|$)/g, '$1') };   // emoji perse dal canale («? ? SERVIZIO INFOMOBILITÀ ?? ?»)
    const nt = norm(m.text.replace(/https?:\/\/\S+/g, ' ')), rp = nt.length >= 40 ? reposts.get(nt) : null;
    // solo per messaggi con una data scritta e un avviso ancora valido: i testi fissi ripetuti («Attivato servizio sostitutivo TRAM…») sono eventi nuovi
    if (rp && m.pubMs - rp.published <= 14 * DAY && rp.to > m.pubMs && new RegExp(`\\d{1,2}\\s+${MON_RE}`, 'i').test(m.text)) {
      rp.ev ||= newEv(rp); rp.ev.keys.add(m.key); rp.ev.msgs.push({ key: m.key, url: m.url, fonte: 'telegram', pub: m.pubMs, ruolo: 'stessa notizia', certezza: 'esplicita' });
      rp.ev.hist.push({ at: m.pubMs, azione: 'stesso messaggio ripubblicato su Telegram', msg: m.key, certezza: 'esplicita' });
      continue;
    }
    const links = (m.links || []).map(l => byUrl.has(l) ? l : [...byUrl.keys()].find(u => stessaPagina(u, l)) || l);   // indirizzi allungati -> quello dell'RSS
    // già presente dal sito ACTV: si unisce. MA se il messaggio è molto più recente della notizia a cui rimanda (ACTV aggiorna spesso la stessa
    // pagina, es. "chiusura di via Pio X: ulteriore proroga" datata settembre e riannunciata a novembre), vale il messaggio: date e testo nuovi.
    let first = links.find(l => byUrl.has(l) && m.pubMs - byUrl.get(l).published <= RELINK_MS), tgv = null;
    // oltre i 2 giorni: stessa notizia solo se il messaggio ripete il periodo della pagina (date proprie, tutte dentro quel periodo) e non annuncia
    // variazioni, annullamenti o ripristini (es. P.le Roma "G", notizia del 5/11 e messaggio dell'8/11 con le stesse date). Date nuove: vale il messaggio (Pio X).
    if (!first && links.some(l => byUrl.has(l)) && !SERVICE_MSG.test(m.text)) {
      tgv = interp(ctx, 'tgv', m.key, m.text + '|' + m.pubMs, () => parseValidity(m.text, m.pubMs, 'tg', ctx));
      const t = noAccents(m.text.toLowerCase());
      if (tgv.dated && !tgv.open && !CANCEL_RE.test(t) && !CHANGE_RE.test(t) && !RELINK_NEWS.test(t.replace(POINTER_RE, ' ').replace(/\bripristino (?:dell['’ ]\s*)?ora (?:solare|legale)/g, ' ')))
        first = links.find(l => { const r = byUrl.get(l); return r && r.dated && !r.open && tgv.from >= r.from && tgv.to <= r.to; });
    }
    if (first) {
      const it = byUrl.get(first); it.source = 'both'; it.tgUrl = m.url; if (nt.length >= 40) reposts.set(nt, it); addStrikeInfo(it, m.text, m.links);
      it.ev ||= newEv(it); it.ev.keys.add(m.key); it.ev.msgs.push({ key: m.key, url: m.url, fonte: 'telegram', pub: m.pubMs, ruolo: 'stessa notizia', certezza: 'esplicita' });
      it.ev.hist.push({ at: m.pubMs, azione: 'stessa notizia su Telegram (link alla pagina ACTV)', msg: m.key, certezza: 'esplicita' });
      continue;
    }
    if (SERVICE_MSG.test(m.text) || !m.text.trim()) continue;                // "… pinned a photo": messaggi di servizio del canale
    if (cleanTitle(m.text.replace(/#[\p{L}\p{N}_]+/gu, ' ')).replace(/[^\p{L}\p{N}]/gu, '').length < 3) continue;   // solo «#MUOVERSIVENEZIA» (foto senza testo): niente «Avviso» vuoto
    if (PARK_FULL.test(noAccents(m.text.toLowerCase())) && !/\b(?:linea|linee|fermata|bus|tram|vaporett)/i.test(m.text)) continue;   // «Park Candiani temporaneamente al completo»: parcheggi, non servizio
    const rows = m.text.split('\n').map(s => s.trim()).filter(Boolean), k = rows.findIndex(r => cleanTitle(r).length >= 3);
    const row = cleanTitle(rows[k] ?? ''), lungo = row.length > 110;            // titolo tagliato: la frase intera resta nel testo («Causa incidente sulla Strada Statale Romea…»)
    const title = short(row || 'Avviso', 110), body = (lungo ? [row, ...rows.slice(k + 1)] : rows.slice(k + 1)).join(' ');
    const it = { key: m.key, id: idOf(m.key), source: 'telegram', title, text: short(body || title, 700), url: m.links.find(l => /actv|avm/.test(l)) || m.url, tgUrl: m.url,
      published: m.pubMs, ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      ...interp(ctx, 'tg', m.key, m.text + '|' + m.pubMs, () => ({ ...parseValidity(soloModifica(m.text), m.pubMs, 'tg', ctx), ...analyze(title, m.text, ctx) })) };
    if (keep(it)) {
      applyAi(it, m, ctx); addStrikeInfo(it, m.text, m.links); items.push(it); if (nt.length >= 40) reposts.set(nt, it);
      // PROROGA o VARIAZIONE annunciata su Telegram con il link alla pagina ACTV di una notizia più vecchia (es. via Pio X: pagina di settembre,
      // messaggio di novembre «ulteriormente prorogata»): il messaggio prende il posto della notizia, che non compare più due volte.
      // Solo con riferimento esplicito (stesso link) e parole di variazione; mai per annullamenti (li gestiscono i fili) né per date senza variazione.
      const tt = noAccents(m.text.toLowerCase()), old = links.map(l => byUrl.get(l)).find(r => r && r.source === 'actv' && r.published < it.published);
      if (old && it.dated && (CHANGE_RE.test(tt) || /\bulterior\w*/.test(tt)) && !CANCEL_RE.test(tt)) {
        old.superseded = it.key; it.url = old.url;
        if (!it.lines.length && old.lines.length) { it.lines = old.lines; it.lk = old.lk; }            // la proroga di solito non rinomina le linee: valgono quelle della notizia
        if (!it.stops.length && old.stops.length) { it.stops = old.stops; it.stopNames = old.stopNames; }
        it.ev ||= newEv(it); it.ev.hist.push({ at: it.published, azione: 'sostituisce la notizia ACTV (stesso link, proroga o variazione)', msg: old.key, certezza: 'esplicita' });
      }
    }
  }
  for (let i = items.length - 1; i >= 0; i--) if (items[i].superseded) items.splice(i, 1);
  thread(items);
  return { items, ctx, ver: src.ver, tg: src.tg };
}

// SCIOPERO: FINESTRA DI ESPOSIZIONE, FASCE GARANTITE E LINK UFFICIALI (v33.3, dall'archivio: comunicati ACTV del 19/10 e del 6/11/2026,
// messaggi Telegram 11833, 11855, 11907, 11920). ACTV annuncia lo sciopero per un giorno intero («24 ore per venerdì 20 novembre»); le fasce
// garantite sono scritte nel testo («garantite tutte le corse in partenza dal capolinea a partire dalle ore 06:00 e fino alle ore 08:59 e a
// partire dalle ore 16:30 fino alle ore 19:29»); il servizio torna regolare con le prime corse del mattino dopo (navigazione: «Il giorno 21
// novembre le corse delle 5.00…»). Quindi:
//  · finestra in cui l'app lo mette in evidenza (scheda iniziale e pulsante «Sciopero»): da 8 ore prima dell'inizio alle 05:00 del giorno dopo;
//  · fasce garantite ricavate solo dalle frasi con «garantit…» (non dagli orari delle singole corse);
//  · link: la pagina ACTV, il messaggio Telegram e gli altri indirizzi ACTV citati (es. un PDF), solo domini ACTV/Telegram (safeUrl), al massimo 4.
const STRIKE_PRE_MS = 8 * 3600e3, STRIKE_POST_H = 5;
const FASCIA_RE = /(?:dalle?|a partire dalle?)\s*(?:ore\s*)?(\d{1,2})[.:](\d{2})\s*(?:e\s*)?(?:(?:e\s*)?fino alle|sino alle|alle|-|–)\s*(?:ore\s*)?(\d{1,2})[.:](\d{2})/gi;
function fasceOf(text) {
  const out = [];
  for (const sent of String(text).split(/[\n;]+|\.(?=\s+[A-ZÀ-Ý])/)) {
    if (!/garantit/i.test(sent)) continue;
    for (const m of sent.matchAll(FASCIA_RE)) {
      const a = `${m[1].padStart(2, '0')}:${m[2]}`, b = `${m[3].padStart(2, '0')}:${m[4]}`;
      if (+m[1] < 24 && +m[3] < 24 && !out.some(x => x[0] === a && x[1] === b)) out.push([a, b]);
    }
    if (out.length) break;                                           // la prima frase con le fasce (le altre di solito le ripetono)
  }
  return out.slice(0, 4);
}
function addStrikeInfo(it, text, links = []) {
  if (!STRIKE_RE.test(noAccents((it.title + ' ' + text).toLowerCase()))) return;
  if (!it.fasce?.length) { const f = fasceOf(text); if (f.length) it.fasce = f; }
  const xl = new Set(it.xl || []);
  for (const l of links) { const u = safeUrl(l); if (u && !/\/\/(?:t|telegram)\.me\//.test(u)) xl.add(u); }
  if (xl.size) it.xl = [...xl].slice(0, 4);
}
function strikeMeta(it) {
  const d1 = cal.romeYmd(Math.max(it.from, it.to - 1000)), nd = new Date(Date.UTC(+d1.slice(0, 4), +d1.slice(4, 6) - 1, +d1.slice(6, 8) + 1));
  const fino = Math.max(it.to, romeMs(nd.getUTCFullYear(), nd.getUTCMonth() + 1, nd.getUTCDate(), STRIKE_POST_H * 3600));
  const link = [];
  if (safeUrl(it.url) && !/\/\/(?:t|telegram)\.me\//.test(it.url) && !/\.pdf(?:$|[?#])/i.test(it.url)) link.push({ url: it.url, label: 'Comunicato ACTV' });
  for (const u of it.xl || []) if (!link.some(l => l.url === u)) link.push({ url: u, label: /\.pdf(?:$|[?#])/i.test(u) ? 'Documento ACTV (PDF)' : 'Pagina ACTV' });
  const tg = safeUrl(it.tgUrl || (/\/\/(?:t|telegram)\.me\//.test(it.url) ? it.url : ''));
  if (tg) link.push({ url: tg, label: 'Messaggio sul canale Telegram ACTV' });
  return { inizio: it.from, fine: it.to, da: it.from - STRIKE_PRE_MS, fino, fasce: it.fasce || [], link: link.slice(0, 5), aggiornamenti: (it.upd || []).slice().reverse() };
}

// SCIOPERO CON IL GIORNO NEL TITOLO («sciopero generale nazionale 24h - 20 novembre 2026», avvisi del 30/10 e del 20/11/2026): la pagina cita anche
// date accessorie (prenotazioni «entro le 23:59 di giovedì 19», corse «del giorno 21» dopo la ripresa) che allungavano lo sciopero a tre giorni.
// Se il titolo nomina un solo giorno, senza orari, l'avviso vale quel giorno.
function strikeDay(title, pubMs, v) {
  if (!/\bsciopero\b/i.test(title) || /\d{1,2}[.:]\d{2}/.test(title)) return v;
  const ds = findDates(title, pubMs); if (ds.length !== 1) return v;
  const d = ds[0], from = romeMs(d.y, d.m, d.d, 0), to = romeMs(d.y, d.m, d.d, 86399);
  const { giorni, untilEnd, ...rest } = v;
  return { ...rest, from, to, open: false, dated: true };
}

// Elenco finale (API /api/avvisi): avvisi in corso o in arrivo entro 3 giorni, con lo stesso formato della v23
function build(now = Date.now(), { interni = false } = {}) {   // interni: solo per i test (dati interni dell'evento, es. closure)
  const { items, ctx, tg } = prepare(now);
  const aw = autoWater(now, ctx, items);                                     // acqua alta: misura + previsione + avvisi ufficiali
  if (aw.item) items.push(aw.item);
  const readings = fog.sensors(meteo.misure({ categoria: 'visibilita', fonte: 'veporto' }).visibilita);
  const { active, closedAt } = fog.tracking(tg, now);
  const relevantReadings = readings.filter(x => x.at > closedAt && x.at <= now);
  const episode = active || fog.estimatedEpisode(relevantReadings, now, closedAt);
  if (episode) {
    const [latest, ...updates] = episode.updates;
    const scope = fog.scope(fogPlan, episode.updates, relevantReadings);
    const affected = items.filter(it => !it.drop && !it.resolved && it.from <= now && it.to >= now &&
      [it.url, it.tgUrl].some(url => episode.urls.has(url)));
    const lines = new Map(affected.flatMap(it => it.lines).filter(l => l.s === 'nav').map(l => [l.n, l]));
    for (const n of scope.lines) for (const l of ctx.known?.get(n) || []) {
      if (l.s === 'nav') lines.set(l.n, { n: l.n, s: l.s, c: l.c || null });
    }
    const stops = new Set(affected.flatMap(it => it.stops).filter(id => id.startsWith('nav:')));
    const stopNames = new Map(affected.flatMap(it => it.stopNames).filter(s => s.s === 'nav').map(s => [s.n, s]));
    if (scope.threshold) for (const section of scope.sections) for (const row of section.rows) {
      if (/\bregolari\.?$/i.test(row)) continue;
      for (const [k, match] of stopMentions(row, ctx.byName)) if (match.strong) {
        for (const id of match.ids) if (id.startsWith('nav:')) {
          stops.add(id);
          const n = ctx.nameOf?.(id) || k;
          stopNames.set(n, { n, s: 'nav' });
        }
      }
    }
    // I messaggi generali sono già nel riepilogo. Gli effetti specifici conservano la propria scheda e validità.
    for (const it of affected) if (it.source === 'telegram' && !it.lines.length && !it.stops.length && !it.dated) it.drop = true;
    items.push({ id: 'piano-nebbia-actv', source: latest ? 'telegram' : 'auto', title: 'Piano Nebbia ACTV',
      text: latest?.text || 'Visibilità ridotta rilevata dai visibilimetri. Le variazioni effettive sono comunicate da ACTV.',
      url: latest?.url, published: latest?.at || episode.from, from: episode.from, to: episode.to, dated: true,
      general: !lines.size && !stops.size, lines: [...lines.values()], stops: [...stops], stopNames: [...stopNames.values()],
      fog: { url: fog.PLAN, updates, sensors: readings, threshold: scope.threshold, basis: scope.basis,
        confirmed: affected.some(it => ['no_service', 'reduced', 'detour', 'stop_moved', 'restoring'].includes(classify(it).effect) &&
          (it.lines.some(l => l.s === 'nav') || it.stops.some(id => id.startsWith('nav:')))) ||
          /\b(?:attivat[oa]|in vigore|applicat[oa])\b[^.!?]{0,40}\bpiano nebbia\b|\bpiano nebbia\b[^.!?]{0,40}\b(?:attivato|in vigore|applicato)\b/i.test(latest?.text || ''),
        sections: scope.sections } });
  }
  const out = [];
  for (const it of items) {
    const strike = !it.drop && !it.resolved && it.dated && classify(it).effect === 'strike' ? strikeMeta(it) : null;
    if (it.drop || (strike ? strike.fino : it.to) < now - KEEP_EXPIRED_MS) continue;   // unito a un altro, sostituito, chiuso o scaduto (sciopero: fino alle 05:00 del giorno dopo)
    const state = it.giorni?.length
      ? (it.giorni.some(([a, b]) => a <= now && now <= b) ? 'active' : it.giorni.some(([a]) => a > now && a - now <= UPCOMING_MS) ? 'upcoming' : null)
      : it.from <= now ? 'active' : it.from - now <= UPCOMING_MS ? 'upcoming' : null;
    if (!state) continue;                                                   // troppo lontano nel tempo
    const cl = classify(it);
    const head = noAccents((it.title + ' ' + String(it.text).slice(0, 300)).toLowerCase());
    if (cl.effect === 'other' && ((!it.lines.length && !it.stops.length && NOT_SERVICE.test(head)) || PRESS.test(head))) continue;   // notizie aziendali e di cronaca: non sono avvisi
    const { drop, words, restoring, closure, key, ev, replyTo, dir, seg, ai, aiInfo, aiEffect, superseded, fx, fasce, xl, upd, ...pub } = it; const ambito = ambitoOf(it, cl);
    out.push({ ...pub, title: titoloLeggibile(pub.title, ctx), text: testoLeggibile(pub.text), ...(interni ? { closure, eventId: ev?.id } : {}), ...cl, ...(ambito ? { ambito } : {}), ...(strike ? { sciopero: strike } : {}), state });
  }
  out.sort((a, b) => (a.state === b.state ? 0 : a.state === 'active' ? -1 : 1) || SEV[a.severity] - SEV[b.severity] || b.published - a.published);
  return out.slice(0, 40);
}

// risposta condivisa per 30 s (lo stato dipende dall'ora) e ricalcolata subito quando cambiano fonti, archivio, contesto o marea
let avCache = null;
function getAvvisi() {
  const now = Date.now();
  if (avCache && now >= avCache.at && now - avCache.at < 30e3 && avCache.gen === ST.gen && avCache.v === archivio.version()) return avCache.out;
  const stale = Math.max(ST.rssOk, ST.tgOk) === 0 ? true : now - Math.max(ST.rssOk, ST.tgOk) > STALE_AFTER;
  const out = { updated: Math.max(ST.rssOk, ST.tgOk) || null, stale, errors: { ...ST.errors }, items: build(now) };
  avCache = { at: now, gen: ST.gen, v: archivio.version(), out };
  return out;
}

// MODELLO DEGLI EVENTI (diagnosi /api/avvisi-eventi): tutti gli eventi ricostruiti dall'archivio e dalle fonti, passati, in corso e futuri,
// con comunicazioni, ruoli, certezza dei collegamenti e cronologia. Deterministico: dopo un riavvio si ottiene lo stesso risultato.
const CAUSES = [['STRIKE', /sciopero/], ['WEATHER', /acqua alta|alta marea|nebbia|\bvento\b|bora|maltempo|temporal|neve|ghiaccio|mareggiat/],
  ['DEMONSTRATION', /manifestazion|corteo|presidio|manifestanti/], ['SPECIAL_EVENT', /marathon|maratona|regata|partita|concerto|processione|sagra|festa|commemorazione|evento/],
  ['CONSTRUCTION', /lavori|cantiere|asfaltatur|potatur/], ['MAINTENANCE', /manutenzion/], ['ACCIDENT', /incident/],
  ['TECHNICAL_PROBLEM', /guast|avari|motivi tecnici|problem\w* tecnic|interruzione energia/], ['MEDICAL_EMERGENCY', /malore|soccorso/], ['POLICE_ACTIVITY', /polizia|forze dell.ordine/]];
const causeOf = it => { const s = textOf(it); return (CAUSES.find(([, re]) => re.test(s)) || ['UNKNOWN_CAUSE'])[0]; };
let evCache = null;
function eventi(now = Date.now()) {
  if (evCache && now >= evCache.at && now - evCache.at < 60e3 && evCache.v === archivio.version() && evCache.st === ST.gen) return evCache.out;
  const { items, ver } = prepare(now, { window: false });
  const evs = new Set(items.map(i => i.ev).filter(Boolean)), out = [], aiOf = new Map(items.filter(i => i.aiInfo).map(i => [i.key, i.aiInfo]));
  for (const ev of evs) {
    const h = ev.head, cl = classify(h);
    let stato = ev.chiusura === 'annullato' ? 'annullato' : h.to < now ? 'concluso' : h.from > now || (h.giorni?.length && !h.giorni.some(([a, b]) => a <= now && now <= b)) ? 'programmato' : h.restoring ? 'ripristino in corso' : 'in corso';
    if (h.resolved && ev.msgs.length === 1) stato = 'notizia di ripristino';
    const chiusura = stato === 'concluso' ? (ev.chiusura || (h.closure === 'tecnica' ? 'tecnica' : 'scadenza')) : stato === 'annullato' ? 'annullato' : null;
    const hist = [...ev.hist];
    for (const m of ev.msgs) for (const v of (ver.get(m.key) || []).slice(1)) hist.push({ at: v.seen, azione: `testo modificato dalla fonte (versione ${v.v})`, msg: m.key });
    if (stato === 'concluso' && !ev.chiusura) hist.push({ at: h.to, azione: chiusura === 'tecnica' ? 'chiusura tecnica (60 minuti dal ripristino in corso)' : 'fine del periodo di validità', msg: null });
    hist.sort((a, b) => a.at - b.at);
    out.push({ id: ev.id, stato, chiusura, titolo: h.title, testo: h.text, fonte: h.source, url: h.url, tgUrl: h.tgUrl,
      linee: h.lines.map(l => l.s + ':' + l.n), direzione: h.dir || null, tratto: h.seg || null, fermate: (h.stopNames || []).map(x => x.n),
      causa: causeOf(h), effetto: cl.effect, etichetta: cl.effectLabel, gravita: cl.severity,
      periodo: { inizio: h.from, fine: h.to, aperto: !!h.open, conDate: !!h.dated },
      comunicazioni: ev.msgs.map(m => ({ ...m, versioni: (ver.get(m.key) || []).length || 1, ...(aiOf.get(m.key) ? { ai: aiOf.get(m.key) } : {}) })), cronologia: hist, incerte: ev.incerte });
  }
  out.sort((a, b) => b.periodo.inizio - a.periodo.inizio);
  evCache = { at: now, v: archivio.version(), st: ST.gen, out };
  return out;
}
function eventiDiag() {
  const ev = eventi(), count = {}; for (const e of ev) count[e.stato] = (count[e.stato] || 0) + 1;
  return { archivio: archivio.status(), ai: archivio.aiStatus(), fontiInDiretta: { rss: ST.rss.length, telegram: ST.tg.length, errori: { ...ST.errors } }, conteggio: count, eventi: ev };
}

let started = false;
function start() {
  if (started) return; started = true;
  const run = (fn, every) => { fn().catch(() => {}); setInterval(() => fn().catch(() => {}), every).unref?.(); };
  run(refreshRss, RSS_EVERY); run(refreshTg, TG_EVERY);
  run(refreshFogPlan, 60 * 60e3);
  run(async () => { const ch = await archivio.refresh(); const st = archivio.status(); if (ch || st.errore !== ST.archErr) console.log(`avvisi [archivio]: ${st.errore ? 'errore: ' + st.errore : `ok, ${st.comunicazioni} comunicazioni`}`); ST.archErr = st.errore; }, ARCHIVE_EVERY);
}
// per i test
function _load({ rss = [], tg = [], pages = {} } = {}) { ST.rss = rss; ST.tg = tg; ST.pages = new Map(Object.entries(pages)); ST.rssOk = ST.tgOk = Date.now(); ST.gen = (ST.gen || 0) + 1; }
module.exports = { classify, setTideSource, planForLevel, autoWater, analyze, waterLevel, waterPlan, stopMentions, start, getAvvisi, setContext, parseRss, parseTelegram, parseValidity, articleText, toText, safeUrl, norm, build, eventi, eventiDiag, _load, refreshRss, refreshTg, fetchText, SRC };
