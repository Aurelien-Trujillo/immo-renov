// /api/leads
//   POST   : demande du formulaire de contact -> e-mail via Resend + enregistrement dans la liste Redis "leads"
//   GET    : (protégé par ADMIN_TOKEN) renvoie toutes les fiches enregistrées
//   PUT    : (protégé) ?id=... crée ou met à jour une fiche (page Suivi clients)
//   DELETE : (protégé) ?id=... supprime une fiche
// Format CommonJS : fonctionne sans package.json. Aucune dépendance (Resend et Upstash appelés avec fetch).
// Variables d'environnement Vercel :
//   RESEND_API_KEY, CONTACT_TO_EMAIL           e-mail via Resend
//   KV_REST_API_URL, KV_REST_API_TOKEN         Upstash Redis (API REST)
//   ADMIN_TOKEN                                mot de passe de la page Suivi clients
const crypto = require('crypto');

const LIST = 'leads';
const PROJETS = ['Acheter un bien', 'Louer un bien', 'Vendre un bien', 'Rénovation énergétique', 'Autre demande', "Rejoindre l'équipe"];
const MODES = { TELEPHONE: 'Téléphone', 'E-MAIL': 'E-mail', EMAIL: 'E-mail', SMS: 'SMS', WHATSAPP: 'WhatsApp' };
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
const MAX_FAILS = 10; // tentatives de mot de passe ratées par IP et par 15 min

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
const oneLine = (v, max) => clean(v, max).replace(/[\r\n]+/g, ' ');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const normMode = (v) => MODES[clean(v, 20).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()] || null;
const list = (v, n, max) => (Array.isArray(v) ? v : v ? String(v).split(',') : []).slice(0, n).map((x) => oneLine(x, max)).filter(Boolean);

/* ---------- Redis (API REST Upstash) ---------- */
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
const readRaw = async () => ((await redis(['LRANGE', LIST, 0, -1])).result || []);
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };

/* ---------- POST : validation + e-mail ---------- */
function validate(b) {
  const errors = [];
  const d = {
    nom: oneLine(b.nom, 100),
    prenom: oneLine(b.prenom, 100),
    tel: oneLine(b.tel, 30),
    email: oneLine(b.email, 200),
    message: clean(b.message, 5000),
    projet: oneLine(b.projet, 60),
    cp: oneLine(b.cp, 10),
    ville: oneLine(b.ville, 100),
    delai: oneLine(b.delai, 60),
    travaux: list(b.travaux, 6, 60),
  };
  if (!d.nom) errors.push('nom');
  if (!d.prenom) errors.push('prénom');
  if (d.tel.replace(/[^0-9]/g, '').length < 6) errors.push('téléphone');
  if (!EMAIL_RE.test(d.email)) errors.push('e-mail');
  if (!d.message) errors.push('message');
  if (b.rgpd !== true) errors.push('consentement RGPD');
  if (d.projet && !PROJETS.includes(d.projet)) errors.push('projet');
  const pref = (Array.isArray(b.pref) ? b.pref : b.pref ? [b.pref] : []).map(normMode);
  if (pref.some((m) => !m)) errors.push('mode de contact');
  d.pref = [...new Set(pref)];
  return { errors, d };
}

function parisDate(iso) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

function buildMail(d, createdAt) {
  const rows = [
    ['Date', parisDate(createdAt)],
    ['Projet', d.projet || '-'],
    ['Nom', d.nom],
    ['Prénom', d.prenom],
    ['Téléphone', d.tel],
    ['E-mail', d.email],
    ['Code postal', d.cp || '-'],
    ['Ville du projet', d.ville || '-'],
    ['Délai', d.delai || '-'],
    ['Types de travaux', d.travaux.join(', ') || '-'],
    ['Préférence de contact', d.pref.join(', ') || '-'],
  ];
  const text = rows.map(([k, v]) => `${k} : ${v}`).join('\n') + `\n\nMessage :\n${d.message}\n`;
  const html =
    '<table cellpadding="6" style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px">' +
    rows.map(([k, v]) => `<tr><td style="color:#666;vertical-align:top">${esc(k)}</td><td><strong>${esc(v)}</strong></td></tr>`).join('') +
    '</table><p style="font-family:Arial,sans-serif;font-size:14px;white-space:pre-wrap"><strong>Message :</strong><br>' + esc(d.message) + '</p>' +
    '<p style="font-family:Arial,sans-serif;font-size:12px;color:#888">Répondez directement à ce mail : la réponse part vers le visiteur.</p>';
  const subject = `Nouvelle demande : ${d.projet || 'Contact'} - ${d.nom.toUpperCase()} ${d.prenom}`.slice(0, 200);
  return { subject, text, html };
}

async function sendMail(apiKey, to, d, createdAt) {
  const { subject, text, html } = buildMail(d, createdAt);
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'onboarding@resend.dev',
      to,
      reply_to: d.email, // « Répondre » écrit directement au visiteur
      subject,
      text,
      html,
    }),
  });
  if (!r.ok) {
    let msg = '';
    try { msg = (await r.json()).message || ''; } catch { /* corps non JSON */ }
    throw new Error(`Resend ${r.status}${msg ? ': ' + msg : ''}`);
  }
}

async function handlePost(req, res) {
  // Clé absente : on s'arrête avant toute tentative d'envoi.
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return res.status(500).json({ error: 'Missing RESEND_API_KEY' });

  const raw = req.body && typeof req.body === 'object' ? req.body : null;
  if (!raw) return res.status(400).json({ error: 'Requête invalide.' });
  // Compatibilité avec les anciens noms de champs de cette route.
  const body = { ...raw, rgpd: raw.rgpd ?? raw.rgpdAccepted, pref: raw.pref ?? raw.preferredContact };

  // Anti-spam : champ invisible. Rempli = robot. On répond « ok » sans rien envoyer ni enregistrer.
  if (clean(body.website, 200)) return res.status(200).json({ ok: true });

  const { errors, d } = validate(body);
  if (errors.length) return res.status(400).json({ error: `Merci de vérifier : ${errors.join(', ')}.`, fields: errors });

  const toRaw = process.env.CONTACT_TO_EMAIL;
  if (!toRaw || !String(toRaw).trim()) return res.status(500).json({ error: 'Missing CONTACT_TO_EMAIL' });
  const to = String(toRaw).split(',').map((x) => x.trim()).filter((x) => EMAIL_RE.test(x));
  if (!to.length) throw new Error('Invalid CONTACT_TO_EMAIL');

  const createdAt = new Date().toISOString();
  const lead = {
    id: crypto.randomUUID(),
    createdAt,
    projet: d.projet || 'Autre demande',
    nom: d.nom,
    prenom: d.prenom,
    telephone: d.tel,
    email: d.email,
    codePostal: d.cp,
    ville: d.ville,
    delai: d.delai,
    travaux: d.travaux,
    preferredContact: d.pref,
    message: d.message,
    statut: 'Nouveau',
  };

  // Enregistrement Redis et e-mail en parallèle : la demande est reçue dès que l'un des deux réussit.
  const [saved, mailed] = await Promise.allSettled([redis(['RPUSH', LIST, JSON.stringify(lead)]), sendMail(apiKey, to, d, createdAt)]);
  if (saved.status === 'rejected') console.error('leads_redis_error', saved.reason);
  if (mailed.status === 'rejected') console.error('leads_mail_error', mailed.reason);
  if (saved.status === 'rejected' && mailed.status === 'rejected') throw mailed.reason;
  return res.status(200).json({ ok: true });
}

/* ---------- GET / PUT / DELETE : accès protégé par ADMIN_TOKEN ---------- */
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
function givenToken(req) {
  const h = String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  return String((req.query && req.query.token) || '');
}
const ipOf = (req) => String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim() || 'unknown';
async function failures(ip) {
  try { return Number((await redis(['GET', `rl:leads:${ip}`])).result) || 0; } catch { return 0; }
}
async function recordFailure(ip) {
  try { await redis([['INCR', `rl:leads:${ip}`], ['EXPIRE', `rl:leads:${ip}`, 900]], '/pipeline'); } catch { /* limiteur best-effort */ }
}

async function handleAdmin(req, res) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return res.status(500).json({ error: 'Missing ADMIN_TOKEN' });
  const ip = ipOf(req);
  if ((await failures(ip)) >= MAX_FAILS) return res.status(429).json({ error: 'Trop de tentatives. Réessayez dans quelques minutes.' });
  const given = givenToken(req);
  if (!given || !crypto.timingSafeEqual(sha(given), sha(expected))) {
    await recordFailure(ip);
    return res.status(401).json({ error: 'Non autorisé' });
  }

  if (req.method === 'GET') {
    const leads = (await readRaw()).map(parse).filter((x) => x && x.id);
    return res.status(200).json({ leads });
  }

  const id = clean(req.query && req.query.id, 64);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return res.status(400).json({ error: 'Identifiant invalide.' });
  const raws = await readRaw();
  const old = raws.find((s) => { const o = parse(s); return o && o.id === id; });

  if (req.method === 'DELETE') {
    if (old) await redis(['LREM', LIST, 1, old]);
    return res.status(200).json({ ok: true });
  }

  // PUT : crée ou remplace la fiche
  const b = req.body && typeof req.body === 'object' ? req.body : null;
  if (!b) return res.status(400).json({ error: 'Requête invalide.' });
  const t = new Date(b.createdAt);
  const rec = {
    id,
    createdAt: isNaN(t) ? new Date().toISOString() : t.toISOString(),
    projet: oneLine(b.projet, 60) || 'Autre demande',
    nom: oneLine(b.nom, 100),
    prenom: oneLine(b.prenom, 100),
    telephone: oneLine(b.telephone, 30),
    email: oneLine(b.email, 200),
    adresse: oneLine(b.adresse, 150),
    complement: oneLine(b.complement, 150),
    codePostal: oneLine(b.codePostal, 20),
    ville: oneLine(b.ville, 100),
    typeBien: oneLine(b.typeBien, 80),
    surface: oneLine(b.surface, 40),
    budget: oneLine(b.budget, 80),
    secteur: oneLine(b.secteur, 120),
    financement: oneLine(b.financement, 150),
    typeLogement: oneLine(b.typeLogement, 80),
    anneeDpe: oneLine(b.anneeDpe, 80),
    aides: oneLine(b.aides, 150),
    delai: oneLine(b.delai, 80),
    travaux: list(b.travaux, 10, 80),
    preferredContact: list(b.preferredContact, 6, 40),
    message: clean(b.message, 5000),
    statut: oneLine(b.statut, 30) || 'Nouveau',
  };
  const cmds = old ? [['LREM', LIST, 1, old], ['RPUSH', LIST, JSON.stringify(rec)]] : [['RPUSH', LIST, JSON.stringify(rec)]];
  await redis(cmds, '/multi-exec');
  return res.status(200).json({ ok: true });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'POST') return await handlePost(req, res);
    if (req.method === 'GET' || req.method === 'PUT' || req.method === 'DELETE') return await handleAdmin(req, res);
    res.setHeader('Allow', 'GET, POST, PUT, DELETE');
    return res.status(405).json({ error: 'Méthode non autorisée.' });
  } catch (err) {
    console.error('leads_error', err);
    return res.status(500).json({ error: err.message });
  }
};
