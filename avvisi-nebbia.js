'use strict';

const PLAN = 'https://actv.avmspa.it/it/content/nebbia-servizi-di-navigazione-previsti';
const STATIONS = ['San Servolo', 'Marittima', "Sant'Andrea"];
const WINDOW = 6 * 3600000;
const SENSOR_WINDOW = 25 * 60000; // stessa finestra di freschezza di vePORTO in meteo.js
const normalize = s => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const stationKey = s => normalize(s).replace(/[^a-z]/g, '');

// I metri sono visibilità solo quando qualificati come tali. Una misura isolata
// può aggiornare un episodio già accertato, non attivarne uno da sola.
function visibilityReading(text, inEpisode = false) {
  const s = normalize(text).replace(/https?:\/\/\S+/g, ' ').trim();
  const contextual = /\b(?:visibilita|nebbia)\b\s*[:=,–-]?\s*(?:(?:attuale|rilevata|misurata|ridotta|scarsa|pari|media|minima|e|di|a)\s+){0,4}(?:(inferiore|meno|sotto|al di sotto|superiore|oltre|piu di|almeno)\s*(?:a|ai|di|dei)?\s*)?(?:mt\.?\s*(\d{1,4})|(\d{1,4})\s*(?:metr[oi]|mt\.?|m)(?![a-z]))/.exec(s);
  if (contextual) {
    const bound = contextual[1] || '', n = Number(contextual[2] || contextual[3]);
    if (/superiore|oltre|piu di|almeno/.test(bound)) return { m: n, lower: true };
    return { m: bound ? Math.max(0, n - 1) : n, lower: false };
  }
  const isolated = inEpisode && /^(?:mt\.?\s*(\d{1,4})|(\d{1,4})\s*(?:metr[oi]|mt\.?|m))$/.exec(s);
  return isolated ? { m: Number(isolated[1] || isolated[2]), lower: false } : null;
}
function messageType(text, { inEpisode = false } = {}) {
  const s = normalize(text).replace(/https?:\/\/\S+/g, ' ').trim();
  const explicit = /\b(?:nebbia|visibilita)\b/.test(s);
  if (explicit && (/\b(?:piano nebbia (?:revocato|disattivato|cessato)|(?:revoca|disattivazione|cessazione) (?:del )?piano nebbia|visibilita (?:tornata|ritornata) (?:normale|regolare)|nebbia (?:cessata|dissolta|diradata))\b/.test(s) ||
      /\b(?:servizi[oi] (?:di navigazione )?(?:regolar[ei]|ripristinat[oi])|ripristinato (?:il )?servizio (?:di navigazione )?regolare)\b/.test(s) && !/\bline[ae]\b/.test(s))) return 'closed';
  if (/\b(?:non (?:e |sono )?(?:stato |stata )?attivat\w*|non (?:c['’]e|si rileva)|assenza di)\b[^.!?\n]{0,40}\b(?:nebbia|piano nebbia)\b|\b(?:sara|verra)\s+attivat\w*\b[^.!?\n]{0,40}\bpiano nebbia\b/.test(s)) return null;
  if (/\b(?:attivat[oa]|in vigore|applicat[oa])\b[^.!?\n]{0,40}\bpiano nebbia\b|\bpiano nebbia\b[^.!?\n]{0,40}\b(?:attivato|in vigore|applicato)\b/.test(s)) return 'active';
  if (/\b(?:in caso di|in presenza di|eventual[ei]|possibil[ei]|rischio di|prevision[ei] di|previst[aoe])\s+(?:di\s+)?nebbia\b|\bpiano nebbia\b[^.!?\n]{0,50}\bservizi(?: di navigazione)? previsti\b/.test(s)) return null;
  const reading = visibilityReading(s, inEpisode);
  if (reading) return !reading.lower && reading.m < 150 ? 'active' : null;
  if (!explicit) return null;
  if (/\b(?:scarsa|ridotta|limitata|bassa|cattiva)\s+visibilita\b|\bvisibilita\s+(?:scarsa|ridotta|limitata|bassa|cattiva|inferiore)\b/.test(s)) return 'active';
  return /\b(?:per|causa|a causa (?:di|della)|dovut[oa] (?:a|alla))\s+(?:la\s+)?nebbia\b|^nebbia(?:\s*[:–-]|\s*$)|\bnebbia\s+(?:fitta|intensa|persistente|in corso|a banchi)\b/.test(s) ? 'active' : null;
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
    const type = messageType(m.text, { inEpisode: !!active && active.to > m.pubMs });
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
  const reading = visibilityReading(updates[0]?.text, true);
  const telegram = reading && !reading.lower;
  const m = telegram ? reading.m : Math.min(Infinity, ...readings.filter(x => x.state === 'fresh').map(x => x.m));
  const threshold = m < 50 ? 50 : m < 70 ? 70 : m < 150 ? 150 : null;
  const rules = plan && threshold ? [150, 70, 50].filter(n => n >= threshold) : [];
  const sections = (plan && !threshold ? [150, 70, 50] : rules).map(n => ({ threshold: n, rows: plan.get(n) }));
  const lines = new Set();
  for (const n of rules) for (const row of plan.get(n)) {
    if (/\bregolari\.?$/i.test(row)) continue;
    const codes = /\bline[ae]\s+([0-9.,/*\s]+)(?=[:a-z]|$)/i.exec(row)?.[1];
    for (const code of codes?.match(/\d+(?:\.\d+)?/g) || []) lines.add(code);
  }
  return { threshold, basis: telegram ? 'telegram' : threshold ? 'sensors' : null,
    sections, lines: [...lines] };
}

module.exports = { PLAN, sensors, tracking, estimatedEpisode, messageType, parsePlan, scope };
