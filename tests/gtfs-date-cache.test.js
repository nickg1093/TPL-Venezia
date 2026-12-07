const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// Motore live completo con caricamenti e disponibilità RAM controllabili, senza rete o timer di aggiornamento.
function engine() {
  const file = path.join(__dirname, '..', 'live.js');
  const realRequire = createRequire(file);
  const loads = [], callbacks = [];
  let free = true;
  const memory = { quando: f => callbacks.push(f), libera: () => free, recupera: () => free, pulizia: () => {} };
  const pick = { hash: 'new', info: {} };
  const store = { choose: () => ({ pick }) };
  const orari = { perData: (id, cand, date, base, opts) => new Promise((resolve, reject) => loads.push({ id, date, base, opts, resolve, reject })) };
  const module = { exports: {} };
  const context = {
    module, exports: module.exports, console, process, __dirname: path.dirname(file),
    require: name => ({ './memoria': memory, './gtfsstore': store, './orari': orari, './calendar': { ...realRequire('./calendar'), romeYmd: () => '20261206' } }[name] || realRequire(name))
  };
  vm.runInNewContext(fs.readFileSync(file, 'utf8') + '\nmodule.exports.seed = (id, rows = []) => { catalog[id] = rows; };', context, { filename: file });
  const live = module.exports;
  for (const id of ['aut', 'nav']) live.seed(id);
  return { live, loads, pick, callbacks, memory: value => { free = value; } };
}
const feed = (hash, days) => ({ meta: { hash, days } });
const settled = () => new Promise(resolve => setImmediate(resolve));

test('riusa oggi e domani già in memoria anche quando manca RAM per un caricamento', () => {
  const e = engine(), G = feed('new', ['20261205', '20261206', '20261207']);
  e.live.D.nav = G;
  e.memory(false);
  assert.equal(e.live.dataFor('nav', '20261207', true).G, G);
  assert.equal(e.loads.length, 0);
  assert.equal(e.live.dataFor('nav', '20261207').busy, true, 'la finestra completa richiede anche il giorno 8');
});

test('la ricerca diretta riusa il giorno caricato per la mezzanotte, con versione esatta', async () => {
  const e = engine();
  e.live.D.aut = feed('old', ['20261205', '20261206', '20261207']);
  assert.equal(e.live.dataFor('aut', '20261207', true).loading, true);
  const G = feed('new', ['20261207']);
  e.loads[0].resolve(G);
  await settled();
  e.memory(false);
  assert.equal(e.live.dataFor('aut', '20261207', true).G, G);
  assert.equal(e.loads.length, 1);
  e.pick.hash = 'replacement';
  assert.equal(e.live.dataFor('aut', '20261207', true).busy, true);
});

test('richieste concorrenti condividono il caricamento e serializzano i picchi dei due feed', async () => {
  const e = engine();
  e.live.dataFor('aut', '20261207', true);
  e.live.dataFor('aut', '20261207', true);
  e.live.dataFor('nav', '20261207', true);
  assert.equal(e.loads.length, 1);
  e.loads[0].resolve(feed('new', ['20261207']));
  await settled();
  e.live.dataFor('nav', '20261207', true);
  assert.equal(e.loads.length, 2);
  e.loads[1].resolve(feed('new', ['20261207']));
  await settled();
  assert.ok(e.live.dataFor('aut', '20261207', true).G);
  assert.ok(e.live.dataFor('nav', '20261207', true).G);
});

test('il recupero preventivo conserva i giorni pronti, la pressione alta li libera', async () => {
  const e = engine();
  e.live.dataFor('aut', '20261207', true);
  const G = feed('new', ['20261207']);
  e.loads[0].resolve(G);
  await settled();
  e.callbacks.forEach(f => f('preventivo'));
  assert.equal(e.live.dataFor('aut', '20261207', true).G, G);
  e.callbacks.forEach(f => f('alto'));
  e.memory(false);
  assert.equal(e.live.dataFor('aut', '20261207', true).busy, true);
});

test('cache limitata e caricamento fallito: le altre date restano utilizzabili', async () => {
  const e = engine();
  for (const date of ['20261207', '20261208', '20261209', '20261210']) {
    e.live.dataFor('aut', date, true);
    e.loads.at(-1).resolve(feed('new', [date]));
    await settled();
  }
  e.memory(false);
  assert.equal(e.live.dataFor('aut', '20261207', true).busy, true, 'prima alternativa eliminata');
  assert.ok(e.live.dataFor('aut', '20261210', true).G);
  e.memory(true);
  e.live.dataFor('nav', '20261207', true);
  e.loads.at(-1).reject(new Error('ZIP temporaneamente non disponibile'));
  await settled();
  assert.match(e.live.dataFor('nav', '20261207', true).error, /ZIP/);
  assert.equal(e.live.dataFor('nav', '20261208', true).loading, true, 'nessun blocco permanente dopo il fallimento');
  e.loads.at(-1).resolve(feed('new', ['20261208']));
  await settled();
});

test('mezzi esclusi e giorno adiacente con la stessa versione ma corse ancora assenti', () => {
  const file = path.join(__dirname, '..', 'server.js');
  const code = fs.readFileSync(file, 'utf8');
  const fn = code.slice(code.indexOf('function plannerGtfs('), code.indexOf('// "src:id~metri'));
  const calls = [];
  const cal = require('../calendar');
  const context = {
    require: () => ({ ...cal, romeParts: () => ({ ymd: '20261206', secs: 36000 }) }),
    D: { aut: feed('old', ['20261206']) },
    percorso: { C: { HORIZON_S: 18000 } }, live: { hashFor: () => 'same' },
    gtfsFor: (id, date, single) => { calls.push([id, date, single]); return { G: feed('same', [date]) }; }
  };
  vm.runInNewContext(fn + '\nthis.plan = plannerGtfs;', context);
  const r = context.plan({ date: '20261207', secs: 540 }, false, new Set(['nav']));
  assert.deepEqual(calls, [['nav', '20261207', true], ['nav', '20261206', true]]);
  assert.equal(r.Gs[0], context.D.aut, 'fermate già in memoria disponibili per gli accessi a piedi');
  assert.ok(r.feedsByDay['20261206'][1]);
});

test('Informazioni: distingue la versione effettivamente in uso, il periodo dichiarato, la copertura e le versioni future', () => {
  const { live } = engine();
  const calendar = { daily: { days: [true,true,true,true,true,true,true], start: '20261201', end: '20261231' } };
  const future = { daily: { days: [true,true,true,true,true,true,true], start: '20270101', end: '20270131' } };
  live.D.nav = { meta: { hash: 'current', approx: false, coverage: { min: '20261201', max: '20261231' } }, calendar, exByDate: {} };
  live.D.aut = { meta: { hash: 'fallback', approx: true, coverage: { min: '20261101', max: '20261130' } }, calendar: {}, exByDate: {} };
  live.seed('nav', [
    { file: '/tmp/current.zip', hash: 'current', info: { from: '20261201', feedStart: '20261201', feedEnd: '20261231', cover: { min: '20261201', max: '20261231' }, calendar, exByDate: {} } },
    { file: '/tmp/overlap.zip', hash: 'overlap', info: { from: '20261202', cover: { min: '20261201', max: '20261231' }, calendar, exByDate: {} } },
    { file: '/tmp/future.zip', hash: 'future', info: { from: '20270101', cover: { min: '20270101', max: '20270131' }, calendar: future, exByDate: {} } }
  ]);
  const d = JSON.parse(JSON.stringify(live.dateRange()));
  assert.deepEqual(d.per.nav.inUse, { period: { from: '20261201', to: '20261231', basis: 'feed' }, approximate: false });
  assert.deepEqual(d.per.nav.pending, [{ from: '20270101', to: '20270131', basis: 'calendar' }]);
  assert.deepEqual(d.per.aut.inUse, { period: { from: '20261101', to: '20261130', basis: 'calendar' }, approximate: true });
  live.D.aut = { meta: null };
  assert.equal(live.dateRange().per.aut.inUse, null);
  live.D.nav.exByDate = { '20261206': [['daily', 2]] };
  assert.equal(live.dateRange().per.nav.inUse.approximate, true, 'rispetta le eccezioni del calendario');
});

test('Nota futura: solo in Programmato, copertura parziale, dati non verificabili e reset alla data odierna', () => {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/app.js'), 'utf8');
  const fn = code.slice(code.indexOf("let dateNoteKey = ''"), code.indexOf('function syncDateBtn'));
  const el = { id: 'tl-date-note', hidden: true, textContent: '' };
  const dateBtn = { setAttribute() {}, removeAttribute() {} };
  const ctx = { $: () => el, mode: 'sched', dateEl: { value: '2026-12-07' }, localDate: () => '2026-12-06', active: new Set(['nav', 'aut']), dateBtn };
  vm.runInNewContext(fn + '\nthis.note = dateNote;', ctx);
  ctx.note('loading');
  assert.equal(el.hidden, false);
  assert.match(el.textContent, /Verifica/);
  ctx.note('result', { nav: 'available', aut: 'missing' });
  assert.match(el.textContent, /Orari disponibili: navigazione/);
  assert.match(el.textContent, /Orari non disponibili: autobus e tram/);
  ctx.note('result', { nav: 'available', aut: 'available' });
  assert.equal(el.textContent, 'Orari disponibili per la data scelta.');
  ctx.note('result', null);
  assert.match(el.textContent, /non verificabili/);
  ctx.dateEl.value = '2026-12-06';
  ctx.note('loading');
  assert.equal(el.hidden, true);
  ctx.dateEl.value = '2026-12-07';
  ctx.mode = 'live';
  ctx.note('loading');
  assert.equal(el.hidden, true);
});
