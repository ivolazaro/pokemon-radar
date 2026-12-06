// Vercel Serverless Function: /api/card-ai
// Uses GEMINI_API_KEY from Vercel Environment Variables (never exposed to browser)

function extractJson(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json\s*/gi, "").replace(/```\s*/g, "").trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch (_) {
    return null;
  }
}

async function callGemini(apiKey, parts, useSearch) {
  const models = ["gemini-2.5-flash", "gemini-2.0-flash"];
  let lastError = "Erro desconhecido na API Gemini";

  for (const model of models) {
    const body = {
      contents: [{ parts }],
      generationConfig: { temperature: 0.2 }
    };
    if (useSearch) {
      body.tools = [{ google_search: {} }];
    } else {
      body.generationConfig.responseMimeType = "application/json";
    }

    try {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body)
        }
      );
      const data = await resp.json();
      if (!resp.ok) {
        lastError = data?.error?.message || `HTTP ${resp.status}`;
        continue;
      }
      const rawText = (data?.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || "")
        .join("\n");
      const parsed = extractJson(rawText);
      if (parsed) return { ok: true, data: parsed };
      lastError = "Resposta da IA não retornou JSON válido.";
    } catch (err) {
      lastError = err.message || String(err);
    }
  }
  return { ok: false, error: lastError };
}

async function fetchOfficialCardImage(name, number) {
  try {
    const cleanName = String(name || "").replace(/\s*\([^)]*\)/g, "").replace(/[^a-zA-Z0-9\s\-']/g, "").trim();
    const numMatch = String(number || "").match(/([A-Za-z]*\d+)/);
    const numPart = numMatch ? numMatch[1].replace(/^0+(\d)/, "$1") : "";
    if (!cleanName) return "";

    const query = numPart
      ? `name:"${cleanName}" number:${numPart}`
      : `name:"${cleanName}"`;

    const resp = await fetch(
      `https://api.pokemontcg.io/v2/cards?q=${encodeURIComponent(query)}&pageSize=3&select=id,name,number,images`,
      { headers: { Accept: "application/json" } }
    );
    if (!resp.ok) return "";
    const json = await resp.json();
    const first = json?.data?.[0];
    return first?.images?.large || first?.images?.small || "";
  } catch (_) {
    return "";
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");

  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const apiKey = (process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    return res.status(503).json({
      error: "Falta configurar GEMINI_API_KEY nas Environment Variables da Vercel."
    });
  }

  const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
  const action = body.action || "identify";

  // ACTION 1: Identify card from photo & fill real market data
  if (action === "identify") {
    const { imageBase64, mimeType } = body;
    if (!imageBase64) {
      return res.status(400).json({ error: "Imagem em falta." });
    }

    const prompt = `És o Akira, analista especialista em cartas Pokémon (mercado UE/Portugal) para flip e crack & regrade.
Identifica esta carta Pokémon na imagem e pesquisa na web os preços reais mais recentes (convertidos para EUR €) e a Gem Rate aproximada da PSA.
Responde APENAS com um objeto JSON válido (sem texto antes nem depois) com este formato exato:
{
  "name": "Nome da carta (ex: Umbreon V)",
  "number": "Número impresso com # (ex: #189/203 ou #SWSH262)",
  "setName": "Nome curto do set (ex: Evolving Skies, Paldea Evolved, 151, Neo Genesis)",
  "set": "Set e raridade (ex: Evolving Skies · Alternate Full Art)",
  "year": 2021,
  "era": "sv OU swsh OU smxy OU vintage",
  "lang": "EN OU JP",
  "category": "modern OU bgs OU vintage",
  "entryTarget": "Ex: PSA 9 / Raw NM+ ou BGS 9 (Surf 9.5+) ou PSA 8 / Flip UE",
  "targetExit": "PSA 10 OU PSA 9",
  "prices": {
    "raw": 100,
    "psa8": 95,
    "psa9": 130,
    "cgc10": 320,
    "psa10": 520
  },
  "gemRate": 22.5,
  "popSummary": "Resumo curto da população PSA ou contexto de dificuldade",
  "liquidity": "Muito Alta OU Alta OU Low-Pop UE",
  "maxBuyEU": 105,
  "maxBuyNote": "Ex: ≤ 105 € PSA 9 limpo · ≤ 80 € Raw NM+",
  "defaultRegrade": true,
  "alert": "Alerta crítico se existir (ex: print lines, regra Low-Pop, subgrades BGS) ou null",
  "inspect": [
    "Ponto crítico 1 a inspecionar nesta carta específica",
    "Ponto crítico 2 a inspecionar nesta carta específica",
    "Ponto crítico 3 a inspecionar nesta carta específica"
  ]
}
Regras: todos os valores em EUR (números inteiros, sem símbolo €). Nunca misturar 1st Edition com Unlimited. Teto maxBuyEU deve proteger o downside para o mercado europeu/Vinted.`;

    const parts = [
      { text: prompt },
      { inline_data: { mime_type: mimeType || "image/jpeg", data: imageBase64 } }
    ];

    let result = await callGemini(apiKey, parts, true);
    if (!result.ok) {
      // Fallback without search grounding if quota/tool hiccups
      result = await callGemini(apiKey, parts, false);
    }
    if (!result.ok) {
      return res.status(502).json({ error: result.error });
    }

    const c = result.data;
    const officialImg = await fetchOfficialCardImage(c.name, c.number);
    c.image = officialImg || "";
    c.updatedAt = new Date().toISOString().slice(0, 10);

    return res.status(200).json({ ok: true, card: c });
  }

  // ACTION 2: Refresh latest real market prices for an existing card
  if (action === "refresh") {
    const { name, number, setName, set, lang, targetExit } = body;
    if (!name) {
      return res.status(400).json({ error: "Dados da carta em falta." });
    }

    const prompt = `Pesquisa na web as vendas recentes reais (eBay sold / mercado europeu / PriceCharting / PSA Pop) para a carta Pokémon exata:
Carta: ${name} ${number || ""}
Set: ${set || setName || ""}
Idioma: ${lang || "EN"}
Alvo principal: ${targetExit || "PSA 10"}

Converte os valores de mercado para Euros (EUR, números inteiros realistas para venda na Europa, sem inflacionar por spikes isolados).
Responde APENAS com JSON válido:
{
  "prices": {
    "raw": 0,
    "psa8": 0,
    "psa9": 0,
    "cgc10": 0,
    "psa10": 0
  },
  "gemRate": 18.0,
  "popSummary": "Resumo curto atualizado da Pop PSA",
  "maxBuyEU": 0,
  "maxBuyNote": "Teto atualizado em EUR para Vinted/UE"
}`;

    const result = await callGemini(apiKey, [{ text: prompt }], true);
    if (!result.ok) {
      return res.status(502).json({ error: result.error });
    }

    const d = result.data;
    return res.status(200).json({
      ok: true,
      update: {
        prices: d.prices,
        gemRate: d.gemRate,
        popSummary: d.popSummary,
        maxBuyEU: d.maxBuyEU,
        maxBuyNote: d.maxBuyNote,
        updatedAt: new Date().toISOString().slice(0, 10)
      }
    });
  }

  return res.status(400).json({ error: "Ação inválida." });
};
