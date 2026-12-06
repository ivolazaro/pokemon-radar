// Vercel Serverless Function: /api/sync
// Syncs custom cards, price overrides, and favorite stars across PC & Mobile
// Automatically detects Upstash Redis / Vercel KV env vars (zero npm dependencies!)

const REDIS_KEY = "ivo_pokemon_radar_state_v1";

function getRedisConfig() {
  const url = (
    process.env.UPSTASH_REDIS_REST_URL ||
    process.env.KV_REST_API_URL ||
    ""
  ).replace(/\/+$/, "");
  const token = (
    process.env.UPSTASH_REDIS_REST_TOKEN ||
    process.env.KV_REST_API_TOKEN ||
    ""
  ).trim();
  return url && token ? { url, token } : null;
}

module.exports = async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");

  const cfg = getRedisConfig();
  if (!cfg) {
    return res.status(200).json({
      synced: false,
      message: "Upstash Redis ainda não ligado (a usar localStorage)."
    });
  }

  try {
    if (req.method === "GET") {
      const resp = await fetch(`${cfg.url}/get/${encodeURIComponent(REDIS_KEY)}`, {
        headers: { Authorization: `Bearer ${cfg.token}` }
      });
      const data = await resp.json();
      let state = { customCards: [], overrides: {}, stars: null };
      if (data && typeof data.result === "string" && data.result) {
        try {
          state = JSON.parse(data.result);
        } catch (_) {}
      }
      return res.status(200).json({ synced: true, state });
    }

    if (req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
      const payload = JSON.stringify({
        customCards: Array.isArray(body.customCards) ? body.customCards : [],
        overrides: body.overrides && typeof body.overrides === "object" ? body.overrides : {},
        stars: Array.isArray(body.stars) ? body.stars : [],
        updatedAt: new Date().toISOString()
      });

      const resp = await fetch(`${cfg.url}/set/${encodeURIComponent(REDIS_KEY)}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          "Content-Type": "text/plain; charset=utf-8"
        },
        body: payload
      });

      if (!resp.ok) {
        return res.status(502).json({ synced: false, error: `Redis HTTP ${resp.status}` });
      }
      return res.status(200).json({ synced: true, ok: true });
    }

    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({ synced: false, error: err.message || String(err) });
  }
};
