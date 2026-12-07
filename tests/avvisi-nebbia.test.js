const test = require('node:test');
const assert = require('node:assert/strict');
const fog = require('../avvisi-nebbia');
const avvisi = require('../avvisi');
const meteo = require('../meteo');
const now = Date.parse('2026-12-01T16:00:00Z');
const message = (id, offset, text) => ({ id, key: 'tg:' + id, pubMs: now + offset, text,
  url: avvisi.SRC.tgBase + id, links: [] });

test('Piano Nebbia: messaggi ripetuti, ripristino esplicito, scadenza e distanze stradali', () => {
  const first = message(1, -600000, 'Scarsa visibilità, 100 m');
  const repeat = message(2, -300000, 'Scarsa visibilità, 100 m');
  const update = message(3, -120000, 'Nebbia, visibilità 55 metri');
  const closed = message(4, -60000, 'Nebbia diradata: servizi di navigazione regolari');
  const report = fog.tracking([update, first, repeat], now).active;
  assert.equal(report.from, first.pubMs);
  assert.deepEqual(report.updates.map(x => x.url), [update.url, repeat.url]);
  assert.deepEqual(fog.tracking([first, update, closed], now), { active: null, closedAt: closed.pubMs });
  assert.equal(fog.tracking([first], now + 6 * 3600000).active, null);
  assert.equal(fog.messageType('Fermata spostata 150 metri più avanti'), null);
  assert.equal(fog.messageType('100 m'), null, 'una misura isolata non apre un episodio');
  assert.equal(fog.messageType('100 m', { inEpisode: true }), 'active', 'misura isolata in un episodio già accertato');
});

test('Piano ACTV: soglia cumulativa, linee regolari escluse, misure vecchie e assenti', () => {
  const page = '<h3>Visibilità inferiore a mt.150</h3><p><strong>Linee 3:</strong> sospesa</p>' +
    '<p>Linee 1, 13: Regolari.</p><p>Linea 6, 7*, 8*, 10, 18*: SOSPESE</p>' +
    '<h3>Visibilità inferiore a mt. 70</h3><p>Linea 13: servizio limitato</p>' +
    '<h3>Visibilità inferiore a mt. 50</h3><p>Ulteriori limitazioni possibili.</p>';
  const plan = fog.parsePlan(page, avvisi.toText);
  const readings = fog.sensors([
    { stazione: 'San Servolo', disponibile: true, fresco: true, valore: 90, misurato: new Date(now).toISOString() },
    { idStazione: 'SANT’ANDREA', disponibile: false, fresco: false, valore: 30, misurato: new Date(now - 3600000).toISOString() }
  ]);
  assert.deepEqual(readings.map(s => s.state), ['fresh', 'unavailable', 'stale']);
  const local = fog.scope(plan, [{ text: 'Nebbia' }], readings);
  assert.equal(local.threshold, 150);
  assert.equal(fog.estimatedEpisode(readings, now, 0).from, now);
  assert.equal(fog.estimatedEpisode(readings, now, now), null);
  assert.equal(fog.estimatedEpisode(readings, now + 25 * 60000, 0), null);
  assert.deepEqual(local.lines, ['3', '6', '7', '8', '10', '18']);
  const official = fog.scope(plan, [{ text: 'Visibilità inferiore a 70 metri' }], readings);
  assert.equal(official.threshold, 70);
  assert.ok(official.lines.includes('13'));
});

test('avviso pubblico: stima da sensori, poi comunicato ACTV e chiusura senza riuso della lettura', () => {
  const original = meteo.misure;
  meteo.misure = () => ({ visibilita: [{ stazione: 'Marittima', disponibile: true, fresco: true,
    valore: 64, misurato: new Date(now - 300000).toISOString() }] });
  const current = () => avvisi.build(now).find(x => x.id === 'piano-nebbia-actv');
  try {
    avvisi._load();
    assert.equal(current().source, 'auto');
    assert.equal(current().fog.basis, 'sensors');
    assert.equal(current().fog.confirmed, false);
    const notice = message(101, -240000, 'Attivato Piano Nebbia per visibilità inferiore a 70 metri');
    avvisi._load({ tg: [notice] });
    assert.equal(current().source, 'telegram');
    assert.equal(current().fog.basis, 'telegram');
    assert.equal(current().fog.confirmed, true);
    avvisi._load({ tg: [notice, message(102, -60000, 'Piano Nebbia revocato')] });
    assert.equal(current(), undefined);
  } finally {
    meteo.misure = original;
    avvisi._load();
  }
});
