// /api/stats : statistiques de clics et de vues (même base Upstash Redis que les fiches clients)
//   POST : enregistre un événement anonyme  { t: "v" (vue) | "c" (clic), s: section, b: nom du bouton (clics) }
//          ou un événement du chatbot, compté à part :
//          { t: "b", e: "chatbot_click" | "chatbot_sq" (question suggérée, q) | "chatbot_free" (question libre, n=1 si sans réponse), s: section }
//   GET  : (protégé par ADMIN_TOKEN) ?period=7|30|all  -> clics et vues agrégés
// Stockage : un hash Redis par jour (stats:AAAA-MM-JJ), champs "v|section", "c|section|bouton" et, pour le chatbot
// (jamais mélangé aux clics ni au taux de clic global), "b|open|section", "b|sq|section|question", "b|free|section", "b|nores|section".
// Aucune donnée personnelle (pas d'IP, pas de cookie) n'est conservée dans les statistiques.
// CommonJS, sans dépendance. Variables : KV_REST_API_URL, KV_REST_API_TOKEN, ADMIN_TOKEN.
const crypto = require('crypto');

const MAX_FAILS = 10;      // mots de passe ratés par IP et par 15 min
const MAX_PER_MIN = 120;   // événements par IP et par minute
const MAX_FIELDS_DAY = 400; // champs distincts par jour (protège contre la pollution)
const KEEP_SECONDS = 400 * 24 * 3600;

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001F\u007F|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

async function redis(commands, path = '') {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url) throw new Error('Missing KV_REST_API_URL');
  if (!token) throw new Error('Missing KV_REST_API_TOKEN');
  const r = await fetch(url.replace(/\/+$/, '') + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(commands),
  });
  const j = await r.json().catch(() => ({}));
  const failed = Array.isArray(j) ? j.find((x) => x && x.error) : j && j.error ? j : null;
  if (!r.ok || failed) throw new Error('Redis: ' + ((failed && failed.error) || r.status));
  return j;
}

const dayStr = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
const ipOf = (req) => String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim() || 'unknown';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
function givenToken(req) {
  const h = String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  return String((req.query && req.query.token) || '');
}

async function handlePost(req, res) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = null; } }
  if (!b || typeof b !== 'object') return res.status(400).json({ error: 'Requête invalide.' });
  const t = b.t === 'v' || b.t === 'c' || b.t === 'b' ? b.t : null;
  const s = String(b.s || '');
  if (!t || !/^[a-z0-9-]{1,40}$/.test(s)) return res.status(400).json({ error: 'Événement invalide.' });
  let field = `v|${s}`;
  let extra = null;
  if (t === 'b') {
    const e = String(b.e || '');
    if (e === 'chatbot_click') field = `b|open|${s}`;
    else if (e === 'chatbot_sq') {
      const q = clean(b.q, 80);
      if (!q) return res.status(400).json({ error: 'Question manquante.' });
      field = `b|sq|${s}|${q}`;
    } else if (e === 'chatbot_free') {
      field = `b|free|${s}`;
      if (b.n === 1 || b.n === true) extra = `b|nores|${s}`;
    } else return res.status(400).json({ error: 'Événement invalide.' });
  }
  if (t === 'c') {
    const name = clean(b.b, 60);
    if (!name) return res.status(400).json({ error: 'Bouton manquant.' });
    field = `c|${s}|${name}`;
  }
  const key = `stats:${dayStr(new Date())}`;
  const ip = ipOf(req);
  const rl = `rl:stats:${ip}:${Math.floor(Date.now() / 60000)}`;
  const [n, , len, exists] = await redis([['INCR', rl], ['EXPIRE', rl, 120], ['HLEN', key], ['HEXISTS', key, field]], '/pipeline');
  if (Number(n.result) > MAX_PER_MIN) return res.status(429).json({ error: 'Trop de requêtes.' });
  if (!Number(exists.result) && Number(len.result) >= MAX_FIELDS_DAY) return res.status(204).end();
  const cmds = [['HINCRBY', key, field, 1], ['EXPIRE', key, KEEP_SECONDS]];
  if (extra) cmds.push(['HINCRBY', key, extra, 1]);
  await redis(cmds, '/pipeline');
  return res.status(204).end();
}

async function handleGet(req, res) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return res.status(500).json({ error: 'Missing ADMIN_TOKEN' });
  const ip = ipOf(req);
  let fails = 0;
  try { fails = Number((await redis(['GET', `rl:leads:${ip}`])).result) || 0; } catch { /* best-effort */ }
  if (fails >= MAX_FAILS) return res.status(429).json({ error: 'Trop de tentatives. Réessayez dans quelques minutes.' });
  const given = givenToken(req);
  if (!given || !crypto.timingSafeEqual(sha(given), sha(expected))) {
    try { await redis([['INCR', `rl:leads:${ip}`], ['EXPIRE', `rl:leads:${ip}`, 900]], '/pipeline'); } catch { /* best-effort */ }
    return res.status(401).json({ error: 'Non autorisé' });
  }
  const p = String((req.query && req.query.period) || '30');
  const n = p === 'all' ? 366 : p === '7' ? 7 : 30;
  const days = [];
  for (let i = 0; i < n; i++) days.push(dayStr(new Date(Date.now() - i * 86400000)));
  const out = await redis(days.map((d) => ['HGETALL', `stats:${d}`]), '/pipeline');
  const views = {};
  const clicks = {};
  const chat = { open: {}, free: {}, nores: {}, sqSec: {}, sq: {} };
  out.forEach((o) => {
    const a = (o && o.result) || [];
    for (let i = 0; i + 1 < a.length; i += 2) {
      const parts = String(a[i]).split('|');
      const v = Number(a[i + 1]) || 0;
      if (parts[0] === 'v') views[parts[1]] = (views[parts[1]] || 0) + v;
      else if (parts[0] === 'b') {
        const kind = parts[1], sec = parts[2];
        if (kind === 'open' || kind === 'free' || kind === 'nores') chat[kind][sec] = (chat[kind][sec] || 0) + v;
        else if (kind === 'sq') { const q = parts.slice(3).join('|'); chat.sq[q] = (chat.sq[q] || 0) + v; chat.sqSec[sec] = (chat.sqSec[sec] || 0) + v; }
      } else if (parts[0] === 'c') { const k = parts[1] + '|' + parts.slice(2).join('|'); clicks[k] = (clicks[k] || 0) + v; }
    }
  });
  const rows = Object.keys(clicks).map((k) => { const i = k.indexOf('|'); return { section: k.slice(0, i), button: k.slice(i + 1), clicks: clicks[k] }; });
  const secs = Object.keys(Object.assign({}, chat.open, chat.free, chat.sqSec));
  const sum = (o) => Object.values(o).reduce((x, y) => x + y, 0);
  const chatOut = {
    rows: secs.map((sec) => ({ section: sec, opens: chat.open[sec] || 0, suggested: chat.sqSec[sec] || 0, free: chat.free[sec] || 0, noAnswer: chat.nores[sec] || 0 })),
    suggested: Object.keys(chat.sq).map((q) => ({ question: q, count: chat.sq[q] })),
    totalOpens: sum(chat.open),
    totalSuggested: sum(chat.sq),
    totalFree: sum(chat.free),
    totalNoAnswer: sum(chat.nores),
  };
  return res.status(200).json({
    chat: chatOut,
    period: p === 'all' ? 'all' : String(n),
    from: days[days.length - 1],
    to: days[0],
    rows,
    views,
    totalViews: Object.values(views).reduce((x, y) => x + y, 0),
    totalClicks: rows.reduce((x, r) => x + r.clicks, 0),
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'POST') return await handlePost(req, res);
    if (req.method === 'GET') return await handleGet(req, res);
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Méthode non autorisée.' });
  } catch (err) {
    console.error('stats_error', err);
    return res.status(500).json({ error: err.message });
  }
};
