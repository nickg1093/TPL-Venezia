const test = require('node:test'), assert = require('node:assert');
const { buildCurve } = require('../tide');
const now = Date.UTC(2026, 9, 28, 12, 0), H = 3600e3;
test('curva prevista: raccordo continuo da una misura recuperata e picchi esatti anche fuori griglia', () => {
  const ex = [{ type: 'min', cm: -20, ts: now - 3 * H }, { type: 'max', cm: 60, ts: now + 3 * H + 7 * 60e3 }, { type: 'min', cm: -10, ts: now + 9 * H }];
  const t = now - 40 * 60e3;
  const c = buildCurve(ex, [{ t, cm: 35 }], now);
  assert.deepEqual(c[0], [t, 35]);
  assert.deepEqual(c.find(p => p[0] === ex[1].ts), [ex[1].ts, 60]);
  assert.deepEqual(c.at(-1), [ex[2].ts, -10]);
  assert.ok(c.every((p, i) => !i || p[0] > c[i - 1][0] && p[0] - c[i - 1][0] <= 600e3));
  assert.ok(c.every(p => p[1] >= -10 && p[1] <= 60));
});
test('curva prevista: senza estremo precedente si parte dal livello misurato; senza dati nulla', () => {
  const c = buildCurve([{ type: 'max', cm: 60, ts: now + 3 * H }], [{ t: now - 60e3, cm: 35 }], now);
  assert.equal(c[0][1], 35); assert.ok(c[c.length - 1][0] <= now + 3 * H);   // si ferma all'ultimo estremo noto
  assert.deepEqual(buildCurve([], [], now), []);
  const a = { type: 'max', cm: 60, ts: now + H }, b = { type: 'min', cm: 10, ts: now + 2 * H };
  assert.deepEqual(buildCurve([a, b], [], now)[0], [a.ts, a.cm]);
});
