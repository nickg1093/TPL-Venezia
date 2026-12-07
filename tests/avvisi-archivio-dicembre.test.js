const test = require('node:test');
const assert = require('node:assert/strict');
const A = require('../avvisi');
const F = require('../avvisi-nebbia');
const meteo = require('../meteo');
const records = require('./avvisi-archivio-dicembre.json');
const at = s => Date.parse(s);
const rec = id => records.find(r => r.id === id);
const v = id => { const r = rec(id); return A.parseValidity(r.text, r.pub, r.src); };
const msg = r => ({ key: r.id, id: Number(r.id.slice(3)), pubMs: r.pub, text: r.text, url: r.url, links: r.links || [] });

test('archivio ACTV: spostamenti di fermate in metri non sono episodi di nebbia', () => {
  for (const id of ['tg:11824', 'tg:11796', 'tg:11785', 'tg:11795', 'tg:11899', 'tg:12017']) {
    const r = rec(id);
    assert.equal(F.messageType(r.text), null, id);
    assert.equal(F.tracking([msg(r)], r.pub + 1000).active, null, id);
  }
  assert.equal(F.messageType('In caso di nebbia consultare il Piano Nebbia'), null);
  assert.equal(F.messageType('Visibilità superiore a 200 metri'), null);
  assert.equal(F.messageType('Visibilità inferiore a mt. 70'), 'active');
  assert.equal(F.scope(null, [{ text: 'Visibilità inferiore a mt. 70' }], []).threshold, 70);
  assert.equal(F.scope(null, [{ text: 'Per nebbia fermata anticipata di 40 metri' }], []).threshold, null);
  const now = at('2026-12-06T10:00:00+01:00');
  const first = { id: 1, pubMs: now - 10000, text: 'Scarsa visibilità, 100 m', url: 'https://t.me/muoversivenezia/1' };
  const update = { id: 2, pubMs: now - 1000, text: '55 m', url: 'https://t.me/muoversivenezia/2' };
  assert.equal(F.tracking([update], now).active, null);
  assert.equal(F.tracking([first, update], now).active.updates[0].text, '55 m');
});

test('archivio: notte singola, più notti, date escluse e ora solare', () => {
  const m = v('tg:11952');
  const expected = [23,24,25,26,27,30].map(d => '2026-11-' + d).concat([1,2,3,4].map(d => '2026-12-0' + d));
  assert.deepEqual(m.giorni.map(([s]) => new Date(s + 3600000).toISOString().slice(0,10)), expected);
  assert.equal(m.giorni.length, 10);
  assert.ok(m.giorni.every(([s,e]) => e-s === 7.5 * 3600000));
  for (const id of ['tg:11784','tg:11789']) {
    const n = v(id);
    assert.deepEqual(n.giorni, [[at('2026-10-10T22:00:00+02:00'),at('2026-10-11T05:30:00+02:00')],[at('2026-10-11T22:00:00+02:00'),at('2026-10-12T05:30:00+02:00')]]);
  }
  const single = A.parseValidity('sabato 5 dicembre 2026 dalle 22:00 alle 05:30', at('2026-12-04T10:00:00+01:00'), 'tg');
  assert.equal(single.to, at('2026-12-06T05:30:00+01:00'));
});

test('archivio: data di pubblicazione e titolo non anticipano la sospensione', () => {
  assert.equal(v('tg:11980').from, at('2026-11-28T08:00:00+01:00'));
  const r = rec('rss:10689 at https://actv.avmspa.it');
  const p = A.parseValidity(r.title + '\n' + r.text, r.pub, 'rss');
  assert.equal(p.from, at('2026-12-01T09:00:00+01:00'));
  const asseggiano = v('tg:12017');
  assert.equal(asseggiano.from, at('2026-12-09T08:30:00+01:00'));
  assert.equal(asseggiano.open, true);
  for (const [id, start, end] of [
    ['rss:6624 at https://actv.avmspa.it','2026-12-08T01:00:00+01:00','2026-12-08T03:30:00+01:00'],
    ['rss:10690 at https://actv.avmspa.it','2026-12-10T02:30:00+01:00','2026-12-10T05:00:00+01:00'],
    ['rss:10195 at https://actv.avmspa.it','2026-12-11T00:01:00+01:00','2026-12-11T02:00:00+01:00']
  ]) {
    assert.equal(v(id).from, at(start), id); assert.equal(v(id).to, at(end), id);
  }
});

test('stato API: fascia Miranese attiva solo la notte, programmata fra le finestre', () => {
  const orig = meteo.misure;
  meteo.misure = () => ({ visibilita: [] });
  A.setContext(() => ({ known: new Map(), byName: new Map() }));
  A._load({ tg: [msg(rec('tg:11952'))] });
  try {
    const find = t => A.build(at(t)).find(x => /Miranese/i.test(x.title));
    assert.equal(find('2026-11-24T01:00:00+01:00')?.state, 'active');
    assert.equal(find('2026-11-24T12:00:00+01:00')?.state, 'upcoming');
    assert.equal(find('2026-11-28T23:00:00+01:00')?.state, 'upcoming');
    assert.equal(find('2026-11-30T23:00:00+01:00')?.state, 'active');
  } finally { A._load({}); meteo.misure = orig; }
});

test('una fascia accessoria di pagamento non diventa la finestra della chiusura', () => {
  const x = A.parseValidity('Nei giorni 10, 11 e 12 novembre 2026 il parcheggio chiude anticipatamente alle 22:00 anziché alle 01:30. Durante la chiusura è inibito il transito sulle rampe di ingresso e uscita, con conseguente impossibilità di prelevare la vettura. Dalle ore 20:00 alle ore 08:30 il pagamento della sosta potrà avvenire tramite cassa automatica.', at('2026-11-05T10:00:00+01:00'), 'rss');
  assert.equal(x.from, at('2026-11-10T00:00:00+01:00'));
  assert.equal(x.to, at('2026-11-12T23:59:59+01:00'));
  assert.equal(x.giorni, undefined);
});
