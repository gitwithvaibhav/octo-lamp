// Vercel serverless function: thin wrapper around core.js (stateless; keys are never stored or logged).
const core = require('../core.js');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST only' });
  let body = req.body;
  try { if (typeof body === 'string') body = JSON.parse(body); } catch (_) { return res.status(400).json({ ok: false, error: 'Invalid JSON' }); }
  const out = await core.handle(body || {});
  return res.status(out.status).json(out.json);
};
