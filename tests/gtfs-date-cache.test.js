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
  vm.runInNewContext(fs.readFileSync(file, 'utf8') + '\nmodule.exports.seed = (id) => { catalog[id] = []; };', context, { filename: file });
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
