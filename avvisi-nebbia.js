'use strict';

const PLAN = 'https://actv.avmspa.it/it/content/nebbia-servizi-di-navigazione-previsti';
const STATIONS = ['San Servolo', 'Marittima', "Sant'Andrea"];
const WINDOW = 6 * 3600000;
const SENSOR_WINDOW = 25 * 60000; // stessa finestra di freschezza di vePORTO in meteo.js
const normalize = s => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const stationKey = s => normalize(s).replace(/[^a-z]/g, '');

function messageType(text) {
  const s = normalize(text).replace(/https?:\/\/\S+/g, ' ');
  const explicit = /\b(?:nebbia|visibilita)\b/.test(s);
  const metres = /\b\d{1,4}\s*(?:m|metr[oi])\b/.test(s) &&
    !/\b(?:distanz|spostat|spostament|piu avanti|prima della fermata|dopo la fermata|trasferit|allontanat)\w*/.test(s);
  if (!explicit && !metres) return null;
  if (/\b(?:piano nebbia (?:revocato|disattivato|cessato)|(?:revoca|disattivazione|cessazione) (?:del )?piano nebbia|visibilita (?:tornata|ritornata) (?:normale|regolare)|nebbia (?:cessata|dissolta|diradata))\b/.test(s) ||
      explicit && /\b(?:servizi[oi] (?:di navigazione )?(?:regolar[ei]|ripristinat[oi])|ripristinato (?:il )?servizio (?:di navigazione )?regolare)\b/.test(s) &&
      !/\bline[ae]\b/.test(s)) return 'closed';
  return 'active';
}

function sensors(rows) {
  return STATIONS.map(name => {
    const row = rows.find(x => stationKey(x.idStazione || x.stazione) === stationKey(name));
    const at = Date.parse(row?.misurato);
    if (!Number.isFinite(row?.valore) || row.valore < 0 || !Number.isFinite(at) || (row.fresco && !row.disponibile)) {
      return { name, state: 'unavailable' };
    }
    return { name, m: row.valore, at, state: row.fresco ? 'fresh' : 'stale' };
  });
}

function tracking(messages, now) {
  let active = null, closedAt = 0;
  for (const m of messages.filter(m => m.pubMs <= now && m.pubMs + WINDOW > now)
    .sort((a, b) => a.pubMs - b.pubMs || a.id - b.id)) {
    const type = messageType(m.text);
    if (type === 'closed') { active = null; closedAt = m.pubMs; }
    if (type !== 'active') continue;
    const message = { text: m.text.replace(/https?:\/\/\S+/g, ' ').trim().slice(0, 700), at: m.pubMs, url: m.url };
    if (!active) active = { from: m.pubMs, to: m.pubMs + WINDOW, updates: [], urls: new Set() };
    active.urls.add(m.url);
    const duplicate = active.updates.findIndex(x => normalize(x.text).replace(/\s+/g, ' ') === normalize(message.text).replace(/\s+/g, ' '));
    if (duplicate !== -1) active.updates.splice(duplicate, 1);
    active.updates.unshift(message);
    active.updates.length = Math.min(4, active.updates.length);
    active.to = m.pubMs + WINDOW;
  }
  return { active, closedAt };
}

function estimatedEpisode(readings, now, closedAt) {
  const at = Math.max(0, ...readings.filter(x => x.state === 'fresh' && x.m < 150 &&
    x.at > closedAt && x.at <= now && now - x.at < SENSOR_WINDOW).map(x => x.at));
  return at ? { from: at, to: at + SENSOR_WINDOW, updates: [], urls: new Set() } : null;
}

function parsePlan(html, toText) {
  const headings = [...html.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi)];
  const plan = new Map();
  for (const [i, h] of headings.entries()) {
    const threshold = /visibilita inferiore a\s+mt\.?\s*(150|70|50)\b/.exec(normalize(toText(h[1])));
    if (!threshold) continue;
    const block = html.slice(h.index + h[0].length, headings[i + 1]?.index ?? html.length);
    const rows = [];
    for (const [, , part] of block.split(/<\/div>/i, 1)[0].matchAll(/<(p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
      const text = toText(part).replace(/\s+/g, ' ');
      if (text) rows.push(text);
    }
    if (rows.length) plan.set(Number(threshold[1]), rows);
  }
  if (![150, 70, 50].every(n => plan.has(n))) throw Error('Sezioni del Piano Nebbia ACTV incomplete');
  return plan;
}

function scope(plan, updates, readings) {
  const text = normalize(updates[0]?.text);
  const official = /(?:inferiore|meno|sotto|al di sotto)\s+(?:a |ai |di |dei )?(?:mt\.?\s*)?(150|70|50)\b/.exec(text);
  const lowerBound = /(?:superior[ei]|oltre|piu di|almeno|>)\s*(?:a |ai |di |dei )?(?:mt\.?\s*)?\d{1,4}\s*(?:m|metr[oi])\b/.test(text);
  const metres = !lowerBound && /\b(\d{1,4})\s*(?:m|metr[oi])\b/.exec(text);
  const m = official ? Number(official[1]) - 1 : metres ? Number(metres[1]) :
    Math.min(Infinity, ...readings.filter(x => x.state === 'fresh').map(x => x.m));
  const threshold = m < 50 ? 50 : m < 70 ? 70 : m < 150 ? 150 : null;
  const rules = plan && threshold ? [150, 70, 50].filter(n => n >= threshold) : [];
  const sections = (plan && !threshold ? [150, 70, 50] : rules).map(n => ({ threshold: n, rows: plan.get(n) }));
  const lines = new Set();
  for (const n of rules) for (const row of plan.get(n)) {
    if (/\bregolari\.?$/i.test(row)) continue;
    const codes = /\bline[ae]\s+([0-9.,/*\s]+)(?=[:a-z]|$)/i.exec(row)?.[1];
    for (const code of codes?.match(/\d+(?:\.\d+)?/g) || []) lines.add(code);
  }
  return { threshold, basis: official || metres ? 'telegram' : threshold ? 'sensors' : null,
    sections, lines: [...lines] };
}

module.exports = { PLAN, sensors, tracking, estimatedEpisode, messageType, parsePlan, scope };
