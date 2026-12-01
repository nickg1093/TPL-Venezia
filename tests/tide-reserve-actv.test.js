const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../tide-forecast');

const now = Date.parse('2026-07-01T21:40:00Z');
const widget = `<section id="block-actv-tide-actv-tide">
  <label>Livello attuale</label><span>32cm</span>
  <label>22:10</label><span>+15 cm</span><span>down</span>
  <label>05:45</label><span>65 cm</span><span>up</span>
  <label>12:50</label><span>10 cm</span><span>down</span>
  Previsione di marea effettuata alle ore 21:00 del 01/07/2026.
  Valore riferito allo zero mareografico di Punta Salute Canal Grande.
</section>`;

test('ACTV: reference datum, local summer time, midnight and observed level', () => {
  const { rows, cm } = F.parseActv(widget, now);
  assert.equal(cm, 32);
  assert.deepEqual(F.normalize(rows, now).points.map(p => [p.type, p.cm, new Date(p.ts).toISOString()]), [
    ['min', 15, '2026-07-01T20:10:00.000Z'],
    ['max', 65, '2026-07-02T03:45:00.000Z'],
    ['min', 10, '2026-07-02T10:50:00.000Z']
  ]);
  assert.throws(() => F.parseActv(widget.replace('Punta Salute', 'Chioggia'), now));
  assert.throws(() => F.parseActv(widget, now + 3 * 86400000));
  assert.throws(() => F.normalize(rows.slice(0, 2), now));
});

test('backend: keeps a valid CPSM forecast and uses the ACTV widget during a source outage', async () => {
  const originalFetch = global.fetch, originalNow = Date.now;
  const freshTide = () => {
    delete require.cache[require.resolve('../tide')];
    return require('../tide');
  };
  const sources = [];
  let outage = false;
  Date.now = () => now;
  global.fetch = async url => {
    sources.push(url);
    if (url.endsWith('livello.json')) return new Response('[]');
    if (url.endsWith('previsione.json') && !outage) return Response.json(F.parseActv(widget, now).rows);
    if (url === F.ACTV_URL) return new Response(widget);
    return new Response(null, { status: 503 });
  };
  const tide = freshTide();
  tide._S.level = { name: 'CPSM', ts: now, cm: 30, src: 'cpsm' };
  tide._S.levelAt = now;
  try {
    const healthy = await tide.getTide();
    assert.equal(healthy.forecastSource, tide.SOURCES.cpsm);
    assert.deepEqual(sources.map(url => url.split('/').pop()), ['previsione.json']);
    outage = true;
    const reserve = freshTide();
    const degraded = await reserve.getTide();
    assert.equal(degraded.forecastSource, reserve.SOURCES.actv);
    assert.equal(degraded.source, reserve.SOURCES.actv);
    assert.equal(degraded.consulted, true);
    assert.equal(degraded.cm, 32);
    assert.equal(degraded.next[0].cm, 65);
    assert.deepEqual(degraded.history, [[now, 32]]);
    assert.equal(sources.filter(url => url === F.ACTV_URL).length, 1);
    assert.ok(!sources.some(url => url.includes('isprambiente.it')));
  } finally {
    Date.now = originalNow;
    global.fetch = originalFetch;
  }
});
