// PAGINA INFORMAZIONI (bottone «i», a tutto schermo): note legali, informativa privacy, permessi, sicurezza, fonti e licenze, avvisi di arrivo attivi.
// Il testo è nella pagina (index.html); qui: apertura/chiusura (anche col tasto «indietro»), indice, avvisi attivi, titolare e contatti.
import { $, esc, icon, api } from './util.js';
import * as Notify from './notify.js';
import { storico } from './guida.js';

const btn = $('info-btn'), card = $('info'), list = $('info-watches'), wbtn = $('watch-btn'), wcount = $('watch-count');
let before = () => {};
export const isOpen = () => !card.hidden;
// avvisi di arrivo attivi su questo dispositivo, con la possibilità di disattivarli
// campanella sopra la «i»: visibile solo con almeno un avviso attivo, con il numero; apre la lista (qui sotto, in cima alla pagina)
export function updateWatchButton() {
  const n = Notify.all().length;
  wbtn.hidden = !n; wcount.textContent = n > 9 ? '9+' : String(n);
  const lab = n === 1 ? '1 avviso di arrivo attivo: apri la lista' : `${n} avvisi di arrivo attivi: apri la lista`;
  wbtn.setAttribute('aria-label', lab); wbtn.title = lab;
}
export function renderWatches() {
  updateWatchButton();
  const ws = Notify.all();
  list.innerHTML = ws.length ? `<h3>${icon('bell', 'sm')} Avvisi di arrivo attivi</h3>` + ws.map(w =>
    `<div class="iw"><span><b>Linea ${esc(w.line || '')}</b>${w.headsign ? ' → ' + esc(w.headsign) : ''}<br><small class="muted">${esc(w.stopName || '')} · ${esc(String(w.lead))} min prima</small></span>`
    + `<button type="button" class="nlink" data-wid="${esc(w.id)}">Disattiva</button></div>`).join('') : '';
}
list.addEventListener('click', async e => {
  const b = e.target.closest('[data-wid]'); if (!b) return;
  const w = Notify.all().find(x => x.id === b.dataset.wid); if (w) await Notify.stopWatch(w);
  renderWatches();
});
// storico sintetico delle novità (testi fissi della guida, guida.js), disegnato all'apertura
function renderNews() {
  const box = $('ip-news-list'); if (!box || box.childElementCount) return;
  box.innerHTML = storico().map(g => `<h4>Versione ${esc(g.v.slice(1))}</h4><ul class="ip-news">${g.items.map(i => `<li><span class="nt">${esc(i.title)}</span><span>${i.html.replace(/<span class="tg-hint">[\s\S]*?<\/span>/g, '')}</span></li>`).join('')}</ul>`).join('');
}
// Le date sono giorni di servizio di Venezia, non istanti da convertire nel fuso del telefono.
const fmtGtfsDay = s => /^\d{8}$/.test(s || '') ? s.slice(6, 8) + '/' + s.slice(4, 6) + '/' + s.slice(0, 4) : '';
function gtfsPeriod(p) {
  if (!p || !fmtGtfsDay(p.from) || !fmtGtfsDay(p.to)) return '';
  return (p.basis === 'feed' ? 'Validità GTFS' : 'Copertura del calendario') + ': dal ' + fmtGtfsDay(p.from) + ' al ' + fmtGtfsDay(p.to);
}
let gtfsRequest = 0;
async function renderGtfs() {
  const token = ++gtfsRequest, ids = ['nav', 'aut'];
  for (const id of ids) { const el = $('ip-gtfs-' + id); if (el) el.textContent = 'Caricamento…'; }
  let data;
  try { data = await api('/api/dates'); } catch { data = null; }
  if (token !== gtfsRequest) return;
  for (const id of ids) {
    const el = $('ip-gtfs-' + id); if (!el) continue;
    const r = data?.per?.[id], current = r?.inUse;
    const lines = [current ? (gtfsPeriod(current.period) || 'Periodo non disponibile') + (current.approximate ? ' · orari indicativi' : ' · orari in uso') : 'Orari in uso non disponibili'];
    const future = [...new Set((r?.pending || []).map(gtfsPeriod).filter(Boolean))];
    for (const p of future) lines.push('Versione futura in archivio: ' + p);
    el.replaceChildren(...lines.flatMap((line, i) => i ? [document.createElement('br'), document.createTextNode(line)] : [document.createTextNode(line)]));
  }
}
export function open() {
  before(); card.hidden = false; btn.setAttribute('aria-expanded', 'true'); renderWatches(); renderNews(); renderGtfs();
  card.style.setProperty('--fp-h', card.querySelector('.fp-h').offsetHeight + 'px');   // l'indice resta agganciato sotto l'intestazione
  card.scrollTop = 0; card.focus({ preventScroll: true });
}
// il tasto «indietro» del telefono la chiude come gli altri livelli (nav.js)
export function close() {
  if (card.hidden) return; card.hidden = true; btn.setAttribute('aria-expanded', 'false');
}
export function init(beforeOpen) {
  before = beforeOpen || before;
  btn.onclick = () => (card.hidden ? open() : close());
  // campanella: apre Informazioni direttamente sulla lista degli avvisi (subito sotto l'intestazione fissa), con il fuoco sul suo titolo
  wbtn.onclick = () => {
    if (card.hidden) open();
    const top = list.getBoundingClientRect().top - card.getBoundingClientRect().top + card.scrollTop - card.querySelector('.fp-h').offsetHeight - 12;
    card.scrollTop = Math.max(0, top);
    const h = list.querySelector('h3'); if (h) { h.setAttribute('tabindex', '-1'); h.focus({ preventScroll: true }); }
  };
  updateWatchButton();
  try { for (const k of ['tpl.giorni', 'tpl.dona.no', 'tpl.dona.aperto']) localStorage.removeItem(k); } catch { /* facoltativo */ }   // v33.9: donazioni tolte
  $('info-close').onclick = () => { close(); btn.focus(); };
  // indice della pagina: scorrimento alla sezione senza toccare l'indirizzo
  card.querySelector('.ip-toc').addEventListener('click', e => {
    const b = e.target.closest('[data-go]'); if (!b) return;
    const t = $(b.dataset.go); if (!t) return;
    t.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    t.querySelector('h3')?.setAttribute('tabindex', '-1'); t.querySelector('h3')?.focus({ preventScroll: true });
  });
  // indice: evidenzia la sezione che si sta leggendo
  const tocBtns = [...card.querySelectorAll('.ip-toc [data-go]')];
  if ('IntersectionObserver' in window) {
    const seen = new Map();
    const io = new IntersectionObserver(es => {
      for (const e of es) seen.set(e.target.id, e.isIntersecting);
      const cur = tocBtns.find(b => seen.get(b.dataset.go));
      for (const b of tocBtns) { if (b === cur) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current'); }
      if (cur) { const t = cur.parentElement; t.scrollLeft = cur.offsetLeft - (t.clientWidth - cur.offsetWidth) / 2; }   // solo in orizzontale
    }, { root: card, rootMargin: '-35% 0px -60% 0px' });
    for (const b of tocBtns) { const s = $(b.dataset.go); if (s) io.observe(s); }
  }
  // contatto del titolare (variabile APP_CONTACT sul server; nessun nome mostrato): un indirizzo e-mail diventa un collegamento
  const contactNode = v => {
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { const a = document.createElement('a'); a.href = 'mailto:' + v; a.textContent = v; return a; }
    if (/^https:\/\//.test(v)) { const a = document.createElement('a'); a.href = v; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = v.replace(/^https:\/\//, ''); return a; }
    return document.createTextNode(v);
  };
  api('/api/about').then(d => {
    if (d?.contact) {
      $('ip-owner-contact').replaceChildren(contactNode(d.contact)); $('ip-owner').hidden = false;
      $('info-contact').replaceChildren(contactNode(d.contact)); $('info-contact-row').hidden = false;
    }
    $('info-version').textContent = `Versione ${d?.version || ''}`;
  }).catch(() => {});
  // crediti della mappa: visibili all'apertura, poi spariscono dopo 5 s o alla prima interazione (linee guida OSMF); crediti completi e
  // diciture obbligatorie sempre qui, in «Fonti e licenze». Quando sulla mappa compaiono per la prima volta le quote misurate (livelli.js,
  // evento «tpl:crediti») tornano visibili per altri 5 s con «Fonte informativa: Insula spa».
  const at = $('osm-attr'); let t = 0;
  const hide = () => { clearTimeout(t); at.classList.add('off'); document.body.classList.add('attr-off'); };   // il pulsante «Percorso» scende al posto dei crediti
  document.addEventListener('tpl:crediti', () => { at.classList.remove('off'); document.body.classList.remove('attr-off'); clearTimeout(t); t = setTimeout(hide, 5000); });
  t = setTimeout(hide, 5000);
  return hide;
}
