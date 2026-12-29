// POST /api/leads : valide la demande du formulaire de contact et vous l'envoie par e-mail via Resend.
// Format CommonJS : fonctionne sans package.json. Aucune dépendance (API Resend appelée avec fetch).
// Variables d'environnement Vercel :
//   RESEND_API_KEY    (obligatoire)  clé API Resend (jamais dans le code)
//   CONTACT_TO_EMAIL  (facultative)  adresse qui reçoit les demandes (plusieurs possibles, séparées par des virgules)
//                                    À défaut : l'adresse de secours ci-dessous.
const FALLBACK_TO = 'aurelien.trujillo.agentco@gmail.com';

const PROJETS = ['Acheter un bien', 'Louer un bien', 'Vendre un bien', 'Rénovation énergétique', 'Autre demande', "Rejoindre l'équipe"];
const MODES = { TELEPHONE: 'Téléphone', 'E-MAIL': 'E-mail', EMAIL: 'E-mail', SMS: 'SMS', WHATSAPP: 'WhatsApp' };
const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, max);
const oneLine = (v, max) => clean(v, max).replace(/[\r\n]+/g, ' ');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const normMode = (v) => MODES[clean(v, 20).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase()] || null;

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
    travaux: (Array.isArray(b.travaux) ? b.travaux : []).slice(0, 6).map((t) => oneLine(t, 60)).filter(Boolean),
  };
  if (!d.nom) errors.push('nom');
  if (!d.prenom) errors.push('prénom');
  if (d.tel.replace(/[^0-9]/g, '').length < 6) errors.push('téléphone');
  if (!EMAIL_RE.test(d.email)) errors.push('e-mail');
  if (!d.message) errors.push('message');
  if (b.rgpd !== true) errors.push('consentement RGPD');
  if (d.projet && !PROJETS.includes(d.projet)) errors.push('projet');
  const prefIn = Array.isArray(b.pref) ? b.pref : b.pref ? [b.pref] : [];
  const pref = prefIn.map(normMode);
  if (pref.some((m) => !m)) errors.push('mode de contact');
  d.pref = [...new Set(pref)];
  return { errors, d };
}

function buildMail(d) {
  const rows = [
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

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Méthode non autorisée.' });
  }
  try {
    // Clé absente : on s'arrête avant toute tentative d'envoi.
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return res.status(500).json({ error: 'Missing RESEND_API_KEY' });

    const raw = req.body && typeof req.body === 'object' ? req.body : null;
    if (!raw) return res.status(400).json({ error: 'Requête invalide.' });
    // Compatibilité avec les anciens noms de champs de cette route.
    const body = { ...raw, rgpd: raw.rgpd ?? raw.rgpdAccepted, pref: raw.pref ?? raw.preferredContact };

    // Anti-spam : champ invisible. Rempli = robot. On répond « ok » sans rien envoyer.
    if (clean(body.website, 200)) return res.status(200).json({ ok: true });

    const { errors, d } = validate(body);
    if (errors.length) return res.status(400).json({ error: `Merci de vérifier : ${errors.join(', ')}.`, fields: errors });

    const to = String(process.env.CONTACT_TO_EMAIL || FALLBACK_TO).split(',').map((x) => x.trim()).filter((x) => EMAIL_RE.test(x));
    if (!to.length) throw new Error('Invalid CONTACT_TO_EMAIL');

    const { subject, text, html } = buildMail(d);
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
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('leads_error', err);
    return res.status(500).json({ error: err.message });
  }
}
