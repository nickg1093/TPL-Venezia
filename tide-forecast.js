'use strict';

const { forecastTime, selectForecast } = require('./forecast-contract');
const ACTV_URL = 'https://actv.avmspa.it/it/content/acqua-alta-servizi-di-navigazione-previsti';
const HOUR = 3600000;

function normalize(rows, now = Date.now()) {
  const result = selectForecast(rows, now);
  const future = result.points.filter(p => p.ts > now);
  if (future.length < 2 || future[0].ts - now > 14 * HOUR ||
      future.some((p, i) => i && (p.type === future[i - 1].type || p.ts - future[i - 1].ts > 14 * HOUR))) {
    throw Error('Estremali futuri incompleti o incoerenti');
  }
  return result;
}

function parseActv(html, now = Date.now()) {
  const widget = /<section\b[^>]*id="block-actv-tide-actv-tide"[^>]*>([\s\S]*?)<\/section>/i.exec(html)?.[1];
  if (!widget) throw Error('Riquadro marea ACTV assente');
  const text = widget.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const emission = /effettuata alle ore (\d\d:\d\d) del (\d\d)\/(\d\d)\/(\d{4})\.\s*Valore riferito allo zero mareografico di Punta Salute/i.exec(text);
  if (!emission) throw Error('Emissione o riferimento ACTV assente');
  const [, time, day, month, year] = emission;
  const issueDay = `${year}-${month}-${day}`;
  const issue = forecastTime(`${issueDay}T${time}:00`);
  if (!issue || issue > now + 300000 || now - issue > 24 * HOUR) throw Error('Emissione ACTV non recente');
  let date = Date.parse(issueDay), previousTime = null;
  const rows = [...text.matchAll(/\b(\d\d:\d\d)\s+([+-]?\d+(?:[.,]\d+)?)\s*cm\s+(up|down)\b/g)].map(([, hm, cm, direction]) => {
    const at = () => forecastTime(`${new Date(date).toISOString().slice(0, 10)}T${hm}:00`);
    const initial = at();
    if ((previousTime === null && initial !== null && initial < issue - 12 * HOUR) ||
        (previousTime !== null && hm < previousTime)) date += 24 * HOUR;
    previousTime = hm;
    const ts = at();
    return { DATA_PREVISIONE: new Date(issue).toISOString(), DATA_ESTREMALE: ts && new Date(ts).toISOString(),
      VALORE: Number(cm.replace(',', '.')), TIPO_ESTREMALE: direction === 'up' ? 'max' : 'min' };
  });
  const level = /Livello attuale\s+([+-]?\d+(?:[.,]\d+)?)\s*cm/i.exec(text);
  const cm = level ? Number(level[1].replace(',', '.')) : NaN;
  return { rows, cm: Math.abs(cm) <= 300 && now - issue <= 6 * HOUR ? Math.round(cm) : null };
}

function createActvReader(headers, boundedText, fetchFn = (...args) => fetch(...args)) {
  let pending, cached, nextAt = 0;
  return async () => {
    if (pending) return pending;
    if (Date.now() < nextAt) {
      if (cached) return cached;
      throw Error('ACTV in attesa del prossimo tentativo');
    }
    cached = null;
    nextAt = Date.now() + 120000;
    pending = (async () => {
      const response = await fetchFn(ACTV_URL, { headers: { ...headers, Accept: 'text/html' },
        signal: AbortSignal.timeout(6000), redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw Error('ACTV HTTP ' + response.status);
      }
      const html = await boundedText(response, 500000), checked = Date.now();
      cached = { ...parseActv(html, checked), checked };
      return cached;
    })().finally(() => { pending = null; });
    return pending;
  };
}

module.exports = { ACTV_URL, normalize, parseActv, createActvReader };
