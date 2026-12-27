export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Méthode non autorisée" });
  }

  const { message, preferredContact, rgpdAccepted, website } = req.body || {};

  if (website) {
    return res.status(200).json({ ok: true });
  }

  if (!message || !String(message).trim() || !rgpdAccepted) {
    return res.status(400).json({ error: "Message ou consentement manquant" });
  }

  const webhookUrl = process.env.LEADS_WEBHOOK_URL;
  if (!webhookUrl) {
    return res.status(500).json({ error: "LEADS_WEBHOOK_URL non configurée" });
  }

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      message: String(message).trim(),
      preferredContact: preferredContact || "TÉLÉPHONE",
      rgpdAccepted: true,
      source: "site-contact",
      createdAt: new Date().toISOString(),
    }),
  });

  if (!response.ok) {
    return res.status(502).json({ error: "Échec enregistrement back-office" });
  }

  return res.status(200).json({ ok: true });
}
