(function () {
  "use strict";

  const STORAGE_STARS = "ivo_poke_radar_stars_v1";
  const STORAGE_CUSTOM = "ivo_poke_radar_custom_v1";
  const STORAGE_OVERRIDES = "ivo_poke_radar_overrides_v1";
  const STORAGE_CHECKS = "ivo_poke_radar_checks_v1";

  let starredIds = new Set(loadJson(STORAGE_STARS, ["magikarp-203-paldea", "charizard-vstar-swsh262", "dragonite-delta-3-113", "lugia-v-186-bgs"]));
  let customCards = loadJson(STORAGE_CUSTOM, []);
  let priceOverrides = loadJson(STORAGE_OVERRIDES, {});
  let checkStates = loadJson(STORAGE_CHECKS, {});
  let cloudSyncEnabled = false;
  let syncTimer = null;

  const state = {
    query: "",
    era: "all",
    setName: "all",
    budget: "all",
    focus: "all",
    sortBy: "multiplier-desc",
    modalCardId: null,
    calc: {
      askPrice: 0,
      shipping: 6.5,
      importOrigin: "eu",
      mode: "regrade",
      regradeCost: 42,
      platform: "ebay",
      targetSale: 0
    }
  };

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch (_) {}
  }

  function applyOverride(baseCard) {
    const ov = priceOverrides[baseCard.id];
    if (!ov) return baseCard;

    const mergedPrices = { ...baseCard.prices, ...(ov.prices || {}) };
    const isPsa9Exit = baseCard.targetExit === "PSA 9";
    const entryBenchmark = isPsa9Exit ? (mergedPrices.psa8 || baseCard.entryBenchmark) : (mergedPrices.psa9 || baseCard.entryBenchmark);
    const exitBenchmark = isPsa9Exit ? (mergedPrices.psa9 || baseCard.exitBenchmark) : (mergedPrices.psa10 || baseCard.exitBenchmark);
    const mult = entryBenchmark > 0 ? Number((exitBenchmark / entryBenchmark).toFixed(1)) : baseCard.multiplier;

    return {
      ...baseCard,
      prices: mergedPrices,
      entryBenchmark,
      exitBenchmark,
      multiplier: mult,
      multiplierLabel: `${mult.toFixed(1)}x (${isPsa9Exit ? "8→9" : "9→10"})`,
      gemRate: ov.gemRate !== undefined ? Number(ov.gemRate) : baseCard.gemRate,
      popSummary: ov.popSummary || baseCard.popSummary,
      maxBuyEU: ov.maxBuyEU !== undefined ? Number(ov.maxBuyEU) : baseCard.maxBuyEU,
      maxBuyNote: ov.maxBuyNote || baseCard.maxBuyNote,
      updatedAt: ov.updatedAt || baseCard.updatedAt || null
    };
  }

  function getAllCards() {
    const rawList = [...customCards, ...(window.POKEMON_RADAR_DATA || [])];
    return rawList.map(applyOverride);
  }

  function formatEur(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
    const val = Number(n);
    const rounded = Math.abs(val - Math.round(val)) < 0.05 ? Math.round(val).toString() : val.toFixed(2);
    return rounded.replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " €";
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fallbackCardImgHandler(imgEl, initials, label) {
    const src = imgEl.getAttribute("src") || "";
    if (src.includes("_hires.png") && !imgEl.dataset.triedLowres) {
      imgEl.dataset.triedLowres = "1";
      imgEl.src = src.replace("_hires.png", ".png");
      return;
    }
    const wrap = document.createElement("div");
    wrap.className = "vault-art-fallback";
    wrap.innerHTML = `<span class="mono" style="font-size:1rem;font-weight:700;color:var(--ink-muted)">${escapeHtml(initials)}</span><span style="font-size:0.7rem">${escapeHtml(label)}</span>`;
    imgEl.replaceWith(wrap);
  }
  window.__cardImgFallback = fallbackCardImgHandler;

  // =========================================================================
  // CLOUD SYNC (/api/sync via Upstash Redis on Vercel, silent fallback local)
  // =========================================================================
  const syncPillEl = document.getElementById("sync-pill");

  function updateSyncPill(text, isSynced) {
    if (!syncPillEl) return;
    syncPillEl.textContent = text;
    syncPillEl.classList.toggle("synced", Boolean(isSynced));
  }

  async function loadCloudState() {
    if (window.location.protocol === "file:") return;
    try {
      const resp = await fetch("/api/sync", { cache: "no-store" });
      if (!resp.ok) return;
      const data = await resp.json();
      if (!data.synced) {
        updateSyncPill("Local", false);
        return;
      }
      cloudSyncEnabled = true;
      updateSyncPill("Cloud Sync ✓", true);

      const remote = data.state || {};
      let changed = false;
      if (Array.isArray(remote.customCards) && remote.customCards.length) {
        // Merge remote + local custom cards by id
        const map = new Map();
        remote.customCards.forEach((c) => map.set(c.id, c));
        customCards.forEach((c) => { if (!map.has(c.id)) map.set(c.id, c); });
        customCards = [...map.values()];
        saveJson(STORAGE_CUSTOM, customCards);
        changed = true;
      }
      if (remote.overrides && typeof remote.overrides === "object") {
        priceOverrides = { ...priceOverrides, ...remote.overrides };
        saveJson(STORAGE_OVERRIDES, priceOverrides);
        changed = true;
      }
      if (Array.isArray(remote.stars) && remote.stars.length) {
        starredIds = new Set(remote.stars);
        saveJson(STORAGE_STARS, [...starredIds]);
        changed = true;
      }
      if (changed) {
        populateSetFilter();
        renderGrid();
      }
    } catch (_) {
      updateSyncPill("Local", false);
    }
  }

  function scheduleCloudPush() {
    saveJson(STORAGE_CUSTOM, customCards);
    saveJson(STORAGE_OVERRIDES, priceOverrides);
    saveJson(STORAGE_STARS, [...starredIds]);

    if (!cloudSyncEnabled || window.location.protocol === "file:") return;
    clearTimeout(syncTimer);
    updateSyncPill("A sincronizar...", true);
    syncTimer = setTimeout(async () => {
      try {
        const resp = await fetch("/api/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            customCards,
            overrides: priceOverrides,
            stars: [...starredIds]
          })
        });
        updateSyncPill(resp.ok ? "Cloud Sync ✓" : "Erro Sync", resp.ok);
      } catch (_) {
        updateSyncPill("Offline", false);
      }
    }, 400);
  }

  // =========================================================================
  // FILTERING & SORTING
  // =========================================================================
  function getFilteredCards() {
    const q = state.query.trim().toLowerCase();
    const list = getAllCards().filter((c) => {
      if (state.era === "starred" && !starredIds.has(c.id)) return false;
      if (state.era !== "all" && state.era !== "starred" && c.era !== state.era) return false;
      if (state.setName !== "all" && (c.setName || c.set) !== state.setName) return false;

      if (state.budget === "80" && c.maxBuyEU > 80) return false;
      if (state.budget === "200" && c.maxBuyEU > 200) return false;
      if (state.budget === "400" && c.maxBuyEU > 400) return false;
      if (state.budget === "400plus" && c.maxBuyEU <= 400) return false;

      if (state.focus === "lowgem" && c.gemRate > 20) return false;
      if (state.focus === "bgs" && c.category !== "bgs") return false;
      if (state.focus === "lowpop" && c.liquidity !== "Low-Pop UE") return false;

      if (q) {
        const hay = [
          c.name,
          c.number,
          c.setName || "",
          c.set,
          c.lang,
          c.entryTarget,
          c.liquidity,
          c.alert || "",
          ...(c.inspect || [])
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      switch (state.sortBy) {
        case "multiplier-desc":
          return b.multiplier - a.multiplier;
        case "gem-asc":
          return a.gemRate - b.gemRate;
        case "ceiling-asc":
          return a.maxBuyEU - b.maxBuyEU;
        case "ceiling-desc":
          return b.maxBuyEU - a.maxBuyEU;
        case "spread-desc":
          return (b.exitBenchmark - b.maxBuyEU) - (a.exitBenchmark - a.maxBuyEU);
        default:
          return 0;
      }
    });

    return list;
  }

  // DOM References
  const gridEl = document.getElementById("vault-grid");
  const countEl = document.getElementById("brand-count");
  const searchInput = document.getElementById("search-input");
  const searchClear = document.getElementById("search-clear");
  const searchKbd = document.getElementById("search-kbd");
  const sortSelect = document.getElementById("sort-select");
  const setFilterSelect = document.getElementById("set-filter-select");

  const cardModalOverlay = document.getElementById("card-modal-overlay");
  const cardModalTitle = document.getElementById("card-modal-title");
  const cardModalSub = document.getElementById("card-modal-sub");
  const cardModalBody = document.getElementById("card-modal-body");

  const photoModalOverlay = document.getElementById("photo-modal-overlay");

  function syncBodyLock() {
    const anyOpen =
      cardModalOverlay.classList.contains("open") ||
      photoModalOverlay.classList.contains("open");
    document.body.classList.toggle("modal-open", anyOpen);
  }

  function populateSetFilter() {
    const all = getAllCards().filter((c) => {
      if (state.era === "starred") return starredIds.has(c.id);
      if (state.era !== "all") return c.era === state.era;
      return true;
    });
    const counts = new Map();
    all.forEach((c) => {
      const s = c.setName || c.set || "Outro";
      counts.set(s, (counts.get(s) || 0) + 1);
    });
    const sortedSets = [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    if (state.setName !== "all" && !counts.has(state.setName)) {
      state.setName = "all";
    }
    setFilterSelect.innerHTML =
      `<option value="all">Set: Todos (${sortedSets.length})</option>` +
      sortedSets
        .map(([name, cnt]) => `<option value="${escapeHtml(name)}" ${state.setName === name ? "selected" : ""}>${escapeHtml(name)} (${cnt})</option>`)
        .join("");
  }

  // =========================================================================
  // RENDER VAULT GALLERY GRID
  // =========================================================================
  function renderGrid() {
    const cards = getFilteredCards();
    countEl.textContent = `${cards.length} ${cards.length === 1 ? "carta" : "cartas"}`;

    if (!cards.length) {
      gridEl.innerHTML = `
        <div class="empty-state">
          <p>Nenhuma carta corresponde aos filtros atuais.</p>
          <button type="button" class="btn btn-subtle" id="reset-filters-btn">Limpar pesquisa e filtros</button>
        </div>`;
      const rb = document.getElementById("reset-filters-btn");
      if (rb) rb.addEventListener("click", resetAllFilters);
      return;
    }

    gridEl.innerHTML = cards
      .map((c) => {
        const isStarred = starredIds.has(c.id);
        const catClass = c.category === "bgs" ? "bgs" : c.category === "vintage" ? "vintage" : "";
        const liqClass = c.liquidity === "Muito Alta" ? "vhigh" : c.liquidity === "Low-Pop UE" ? "lowpop" : "";
        const initials = escapeHtml(c.name.slice(0, 3).toUpperCase());
        const safeNum = escapeHtml(c.number);

        return `
        <article class="vault-card" data-id="${escapeHtml(c.id)}" tabindex="0" role="button" aria-label="Abrir detalhes de ${escapeHtml(c.name)} ${safeNum}">
          <div class="vault-stage">
            <div class="vault-stage-top">
              <div class="vault-stage-left">
                <button type="button" class="star-btn ${isStarred ? "starred" : ""}" data-star="${escapeHtml(c.id)}" aria-label="Guardar nos favoritos" title="Favorito">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="${isStarred ? "currentColor" : "none"}" stroke="currentColor" stroke-width="1.9">
                    <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon>
                  </svg>
                </button>
                <span class="lang-pill">${escapeHtml(c.lang)}</span>
              </div>
              <span class="ceiling-badge" title="Teto máximo recomendado Vinted/UE">≤ ${formatEur(c.maxBuyEU)}</span>
            </div>

            <div class="vault-art-frame">
              ${
                c.image
                  ? `<img class="vault-art-img" src="${escapeHtml(c.image)}" alt="${escapeHtml(c.name)} ${safeNum}" loading="lazy" onerror="window.__cardImgFallback(this,'${initials}','${safeNum}')">`
                  : `<div class="vault-art-fallback"><span class="mono" style="font-size:1rem;font-weight:700">${initials}</span><span style="font-size:0.7rem">${safeNum}</span></div>`
              }
            </div>
          </div>

          <div class="vault-body">
            <div class="vault-title-block">
              <h2 class="vault-name">
                <span class="vault-name-text">${escapeHtml(c.name)}</span>
                <span class="vault-num">${safeNum}</span>
              </h2>
              <p class="vault-set">${escapeHtml(c.set)}</p>
            </div>

            <div class="vault-stats">
              <div class="stat-tile">
                <span class="stat-label">${c.targetExit === "PSA 9" ? "PSA 8 → 9" : "PSA 9 → 10"}</span>
                <span class="stat-val">${Math.round(c.entryBenchmark)}→${Math.round(c.exitBenchmark)}€</span>
              </div>
              <div class="stat-tile">
                <span class="stat-label">Mult.</span>
                <span class="stat-val ${c.multiplier >= 7 ? "pos" : ""}">${escapeHtml(c.multiplier.toFixed(1))}x</span>
              </div>
              <div class="stat-tile">
                <span class="stat-label">Gem Rate</span>
                <span class="stat-val ${c.gemRate <= 15 ? "scarce" : ""}">${escapeHtml(c.gemRate.toFixed(1))}%</span>
              </div>
            </div>

            <div class="vault-foot">
              <span class="target-pill ${catClass}">${escapeHtml(c.entryTarget)}</span>
              <span class="liq-tag ${liqClass}">${escapeHtml(c.liquidity)}</span>
            </div>
          </div>
        </article>`;
      })
      .join("");
  }

  function buildSearchUrls(card) {
    const vQ = encodeURIComponent(card.queries?.vinted || `${card.name} ${card.number}`);
    const eQ = encodeURIComponent(card.queries?.ebay || `Pokemon ${card.name} ${card.number}`);
    const cmQ = encodeURIComponent(card.queries?.cardmarket || `${card.name} ${card.number}`);
    const popQ = encodeURIComponent(card.queries?.psaPop || `Pokemon ${card.name} ${card.number}`);

    return {
      vinted: `https://www.vinted.pt/catalog?search_text=${vQ}&order=newest_first`,
      ebaySoldEU: `https://www.ebay.es/sch/i.html?_nkw=${eQ}&LH_Sold=1&LH_Complete=1&LH_PrefLoc=3`,
      ebayFloorEU: `https://www.ebay.es/sch/i.html?_nkw=${eQ}&LH_BIN=1&_sop=15&LH_PrefLoc=3`,
      cardmarket: `https://www.cardmarket.com/en/Pokemon/Products/Search?searchString=${cmQ}`,
      psaPop: `https://www.psacard.com/pop#0%7C${popQ}`
    };
  }

  // =========================================================================
  // CARD DETAIL WINDOW MODAL + LIVE PRICE REFRESH + INLINE EDITOR
  // =========================================================================
  function openCardModal(id) {
    const card = getAllCards().find((c) => c.id === id);
    if (!card) return;
    state.modalCardId = card.id;

    state.calc.askPrice = card.maxBuyEU;
    state.calc.mode = card.defaultRegrade ? "regrade" : "flip";
    state.calc.regradeCost = card.defaultRegrade ? 42 : 0;
    state.calc.targetSale = card.defaultRegrade ? card.exitBenchmark : card.entryBenchmark;

    renderCardModalContent(card);
    cardModalOverlay.classList.add("open");
    syncBodyLock();
    cardModalBody.scrollTop = 0;
  }

  function closeCardModal() {
    cardModalOverlay.classList.remove("open");
    state.modalCardId = null;
    syncBodyLock();
  }

  function stepModalCard(delta) {
    const list = getFilteredCards();
    if (!list.length || !state.modalCardId) return;
    const idx = list.findIndex((c) => c.id === state.modalCardId);
    if (idx < 0) return;
    const next = list[(idx + delta + list.length) % list.length];
    openCardModal(next.id);
  }

  function renderCardModalContent(card) {
    const urls = buildSearchUrls(card);
    const savedChecks = checkStates[card.id] || {};
    const initials = escapeHtml(card.name.slice(0, 3).toUpperCase());
    const safeNum = escapeHtml(card.number);
    const isCustom = String(card.id).startsWith("custom-");
    const hasOverride = Boolean(priceOverrides[card.id]);
    const barWidth = Math.max(12, Math.min(100, Math.round((card.gemRate / 26) * 100)));

    cardModalTitle.innerHTML = `<span>${escapeHtml(card.name)}</span><span class="mono" style="font-size:0.8rem;font-weight:400;color:var(--ink-subtle)">${safeNum}</span><span class="lang-pill">${escapeHtml(card.lang)}</span>`;
    cardModalSub.textContent = `${card.set} (${card.year}) · ${card.entryTarget} → ${card.targetExit} · Liquidez: ${card.liquidity}${card.updatedAt ? ` · Atualizado ${card.updatedAt}` : ""}`;

    cardModalBody.innerHTML = `
      <div class="card-modal-grid">
        <div class="modal-left-col">
          <div class="modal-art-box">
            ${
              card.image
                ? `<img class="modal-art-img" src="${escapeHtml(card.image)}" alt="${escapeHtml(card.name)}" onerror="window.__cardImgFallback(this,'${initials}','${safeNum}')">`
                : `<div class="vault-art-fallback" style="height:260px;"><span class="mono" style="font-size:1.2rem;font-weight:700">${initials}</span><span>${safeNum}</span></div>`
            }
          </div>

          <div class="ceiling-card">
            <div class="ceiling-card-top">
              <span class="ceiling-card-label">Teto Máx. Vinted / UE</span>
              <span class="ceiling-card-price">≤ ${formatEur(card.maxBuyEU)}</span>
            </div>
            <div class="ceiling-card-note">${escapeHtml(card.maxBuyNote)}</div>
          </div>

          <div class="pop-card">
            <div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px;">
              <span>Gem Rate PSA 10</span>
              <strong class="mono" style="color:${card.gemRate <= 15 ? "var(--warn-ink)" : "var(--ink)"}">${card.gemRate.toFixed(1)}% · ${escapeHtml(card.multiplierLabel || card.multiplier + "x")}</strong>
            </div>
            <div class="pop-bar-track">
              <div class="pop-bar-fill ${card.gemRate <= 15 ? "scarce" : ""}" style="width:${barWidth}%"></div>
            </div>
            <div style="margin-top:6px;font-size:0.73rem;color:var(--ink-subtle)">${escapeHtml(card.popSummary)}</div>
          </div>

          ${
            isCustom
              ? `<button type="button" class="btn" id="delete-custom-btn" style="color:var(--danger-ink);border-color:var(--danger-border)">Remover Carta Adicionada</button>`
              : ""
          }
        </div>

        <div class="modal-right-col">
          ${card.alert ? `<div class="alert-box">${escapeHtml(card.alert)}</div>` : ""}

          <div>
            <h3 class="block-heading">
              <span>Preços por Grade (€)</span>
              <span class="price-actions">
                <button type="button" class="btn btn-xs btn-subtle" id="btn-refresh-prices" title="Pesquisar preços recentes via IA na Vercel">↻ Atualizar Preços</button>
                <button type="button" class="btn btn-xs" id="btn-edit-prices">Editar</button>
                ${hasOverride ? `<button type="button" class="btn btn-xs" id="btn-reset-override" title="Repor valores originais">Repor</button>` : ""}
              </span>
            </h3>
            <div id="refresh-status-msg" style="display:none;font-size:0.75rem;margin-bottom:7px;color:var(--ink-muted)"></div>

            <div class="grade-matrix">
              <div class="grade-box" data-load-sale="${card.prices.raw}">
                <span class="grade-box-label">Raw NM</span>
                <span class="grade-box-val">${formatEur(card.prices.raw)}</span>
              </div>
              <div class="grade-box" data-load-sale="${card.prices.psa8}">
                <span class="grade-box-label">PSA 8</span>
                <span class="grade-box-val">${formatEur(card.prices.psa8)}</span>
              </div>
              <div class="grade-box ${card.targetExit === "PSA 9" ? "highlight" : ""}" data-load-sale="${card.prices.psa9}">
                <span class="grade-box-label">PSA 9 / BGS 9</span>
                <span class="grade-box-val">${formatEur(card.prices.psa9)}</span>
              </div>
              <div class="grade-box" data-load-sale="${card.prices.cgc10}">
                <span class="grade-box-label">CGC 10</span>
                <span class="grade-box-val">${formatEur(card.prices.cgc10)}</span>
              </div>
              <div class="grade-box ${card.targetExit === "PSA 10" ? "highlight" : ""}" data-load-sale="${card.prices.psa10}">
                <span class="grade-box-label">PSA 10</span>
                <span class="grade-box-val">${formatEur(card.prices.psa10)}</span>
              </div>
            </div>

            <!-- Inline Manual Price Editor -->
            <form class="edit-prices-panel" id="edit-prices-panel">
              <div class="edit-prices-grid">
                <div class="field-mini"><label for="ed-raw">Raw (€)</label><input type="number" id="ed-raw" inputmode="decimal" value="${card.prices.raw}"></div>
                <div class="field-mini"><label for="ed-p8">PSA 8 (€)</label><input type="number" id="ed-p8" inputmode="decimal" value="${card.prices.psa8}"></div>
                <div class="field-mini"><label for="ed-p9">PSA 9 (€)</label><input type="number" id="ed-p9" inputmode="decimal" value="${card.prices.psa9}"></div>
                <div class="field-mini"><label for="ed-c10">CGC 10 (€)</label><input type="number" id="ed-c10" inputmode="decimal" value="${card.prices.cgc10}"></div>
                <div class="field-mini"><label for="ed-p10">PSA 10 (€)</label><input type="number" id="ed-p10" inputmode="decimal" value="${card.prices.psa10}"></div>
                <div class="field-mini"><label for="ed-max">Teto Vinted (€)</label><input type="number" id="ed-max" inputmode="decimal" value="${card.maxBuyEU}"></div>
                <div class="field-mini"><label for="ed-gem">Gem Rate (%)</label><input type="number" id="ed-gem" inputmode="decimal" step="0.1" value="${card.gemRate}"></div>
                <div class="field-mini" style="display:flex;align-items:flex-end;">
                  <button type="submit" class="btn btn-primary" style="width:100%;">Guardar</button>
                </div>
              </div>
            </form>
          </div>

          <div>
            <h3 class="block-heading">
              <span>Atalhos Diretos & Validador de Cert PSA</span>
              <span class="block-sub">Confirmar floor real UE</span>
            </h3>
            <div class="shortcuts-grid">
              <a class="shortcut-link vinted" href="${urls.vinted}" target="_blank" rel="noopener noreferrer">
                <span>Vinted</span>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 17L17 7M7 7h10v10"/></svg>
              </a>
              <a class="shortcut-link ebay" href="${urls.ebaySoldEU}" target="_blank" rel="noopener noreferrer">
                <span>eBay Sold</span>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 17L17 7M7 7h10v10"/></svg>
              </a>
              <a class="shortcut-link" href="${urls.ebayFloorEU}" target="_blank" rel="noopener noreferrer">
                <span>eBay Floor</span>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 17L17 7M7 7h10v10"/></svg>
              </a>
              <a class="shortcut-link" href="${urls.cardmarket}" target="_blank" rel="noopener noreferrer">
                <span>Cardmarket</span>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 17L17 7M7 7h10v10"/></svg>
              </a>
            </div>
            <div class="cert-box">
              <input type="text" id="psa-cert-input" class="cert-input" inputmode="numeric" autocomplete="off" placeholder="Colar nº Cert PSA (ex: 84920133) p/ checar scan & era...">
              <button type="button" class="btn btn-subtle" id="open-cert-btn">Scan PSA</button>
              <a class="btn" href="${urls.psaPop}" target="_blank" rel="noopener noreferrer">PSA Pop</a>
            </div>
            <div id="cert-feedback" class="cert-feedback"></div>
          </div>

          <div>
            <h3 class="block-heading">
              <span>O Que Inspecionar Antes de Comprar</span>
              <span class="block-sub">Pontos críticos desta carta</span>
            </h3>
            <ul class="inspect-list">
              ${(card.inspect || []).map((line) => `<li>${escapeHtml(line)}</li>`).join("")}
            </ul>
            <div class="quick-checks">
              ${[
                ["surface", "Sem print lines / riscos holo"],
                ["centering", "Centering frente ≤ 55/45"],
                ["corners", "4 cantos traseiros limpos"],
                ["crosslist", "Sem cross-listing no eBay"]
              ]
                .map(([key, label]) => {
                  const checked = Boolean(savedChecks[key]);
                  return `
                  <label class="check-pill ${checked ? "checked" : ""}">
                    <input type="checkbox" data-check-key="${key}" ${checked ? "checked" : ""}>
                    <span>${escapeHtml(label)}</span>
                  </label>`;
                })
                .join("")}
            </div>
          </div>

          <div class="calc-panel">
            <h3 class="block-heading">
              <span>Calculadora Rápida de Margem (PT / UE)</span>
              <span class="block-sub">Custos reais all-in</span>
            </h3>
            <div class="calc-grid">
              <div class="calc-field">
                <label for="calc-ask">Preço Anúncio (€)</label>
                <input type="number" id="calc-ask" class="num" inputmode="decimal" step="1" min="0" value="${state.calc.askPrice}">
              </div>
              <div class="calc-field">
                <label for="calc-ship">Portes + Proteção (€)</label>
                <input type="number" id="calc-ship" class="num" inputmode="decimal" step="0.5" min="0" value="${state.calc.shipping}">
              </div>
              <div class="calc-field">
                <label for="calc-origin">Origem Envio</label>
                <select id="calc-origin">
                  <option value="eu" ${state.calc.importOrigin === "eu" ? "selected" : ""}>UE (0% IVA)</option>
                  <option value="non-eu" ${state.calc.importOrigin === "non-eu" ? "selected" : ""}>Fora UE (+23%+12€)</option>
                </select>
              </div>
              <div class="calc-field">
                <label for="calc-mode">Operação</label>
                <select id="calc-mode">
                  <option value="regrade" ${state.calc.mode === "regrade" ? "selected" : ""}>Regrade (~42 €)</option>
                  <option value="flip" ${state.calc.mode === "flip" ? "selected" : ""}>Flip Direto (0 €)</option>
                </select>
              </div>
              <div class="calc-field">
                <label for="calc-platform">Canal Revenda</label>
                <select id="calc-platform">
                  <option value="vinted" ${state.calc.platform === "vinted" ? "selected" : ""}>Vinted (0%)</option>
                  <option value="cardmarket" ${state.calc.platform === "cardmarket" ? "selected" : ""}>Cardmarket (5%)</option>
                  <option value="ebay" ${state.calc.platform === "ebay" ? "selected" : ""}>eBay (13%)</option>
                </select>
              </div>
              <div class="calc-field">
                <label for="calc-sale">Venda Alvo (€)</label>
                <input type="number" id="calc-sale" class="num" inputmode="decimal" step="5" min="0" value="${state.calc.targetSale}">
              </div>
            </div>
            <div class="calc-presets">
              <button type="button" class="preset-btn" data-sale-preset="${card.prices.psa8}">PSA 8 (${card.prices.psa8}€)</button>
              <button type="button" class="preset-btn" data-sale-preset="${card.prices.psa9}">PSA 9 (${card.prices.psa9}€)</button>
              <button type="button" class="preset-btn" data-sale-preset="${card.prices.cgc10}">CGC 10 (${card.prices.cgc10}€)</button>
              <button type="button" class="preset-btn" data-sale-preset="${card.prices.psa10}">PSA 10 (${card.prices.psa10}€)</button>
            </div>
            <div id="calc-output-wrap"></div>
          </div>
        </div>
      </div>
    `;

    bindCardModalEvents(card);
    updateCalculatorOutput(card);
  }

  function bindCardModalEvents(card) {
    // Delete custom card
    const delBtn = document.getElementById("delete-custom-btn");
    if (delBtn) {
      delBtn.addEventListener("click", () => {
        customCards = customCards.filter((c) => c.id !== card.id);
        delete priceOverrides[card.id];
        starredIds.delete(card.id);
        scheduleCloudPush();
        closeCardModal();
        populateSetFilter();
        renderGrid();
      });
    }

    // Inline Edit Prices Toggle & Save
    const editBtn = document.getElementById("btn-edit-prices");
    const editPanel = document.getElementById("edit-prices-panel");
    editBtn.addEventListener("click", () => {
      const open = editPanel.classList.toggle("open");
      editBtn.classList.toggle("active", open);
    });

    editPanel.addEventListener("submit", (e) => {
      e.preventDefault();
      const raw = Number(document.getElementById("ed-raw").value) || 0;
      const psa8 = Number(document.getElementById("ed-p8").value) || 0;
      const psa9 = Number(document.getElementById("ed-p9").value) || 0;
      const cgc10 = Number(document.getElementById("ed-c10").value) || 0;
      const psa10 = Number(document.getElementById("ed-p10").value) || 0;
      const maxBuyEU = Number(document.getElementById("ed-max").value) || card.maxBuyEU;
      const gemRate = Number(document.getElementById("ed-gem").value) || card.gemRate;

      priceOverrides[card.id] = {
        prices: { raw, psa8, psa9, cgc10, psa10 },
        maxBuyEU,
        gemRate,
        updatedAt: new Date().toISOString().slice(0, 10)
      };
      scheduleCloudPush();
      renderGrid();
      openCardModal(card.id);
    });

    // Reset Override
    const resetOvBtn = document.getElementById("btn-reset-override");
    if (resetOvBtn) {
      resetOvBtn.addEventListener("click", () => {
        delete priceOverrides[card.id];
        scheduleCloudPush();
        renderGrid();
        openCardModal(card.id);
      });
    }

    // Live AI Price Refresh via /api/card-ai
    const refreshBtn = document.getElementById("btn-refresh-prices");
    const refreshMsg = document.getElementById("refresh-status-msg");
    refreshBtn.addEventListener("click", async () => {
      if (window.location.protocol === "file:") {
        refreshMsg.style.display = "block";
        refreshMsg.style.color = "var(--warn-ink)";
        refreshMsg.textContent = "A atualização automática funciona no site publicado na Vercel (não em ficheiro local).";
        return;
      }
      refreshBtn.disabled = true;
      refreshBtn.textContent = "A pesquisar...";
      refreshMsg.style.display = "block";
      refreshMsg.style.color = "var(--ink-muted)";
      refreshMsg.textContent = "A consultar vendas recentes e mercado UE...";

      try {
        const resp = await fetch("/api/card-ai", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "refresh",
            name: card.name,
            number: card.number,
            setName: card.setName,
            set: card.set,
            lang: card.lang,
            targetExit: card.targetExit
          })
        });
        const data = await resp.json();
        if (!resp.ok || !data.ok) {
          throw new Error(data.error || `Erro HTTP ${resp.status}`);
        }
        priceOverrides[card.id] = {
          ...(priceOverrides[card.id] || {}),
          ...data.update
        };
        scheduleCloudPush();
        renderGrid();
        openCardModal(card.id);
      } catch (err) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "↻ Atualizar Preços";
        refreshMsg.style.color = "var(--danger-ink)";
        refreshMsg.textContent = err.message || "Falha ao atualizar preços.";
      }
    });

    // Click grade box or preset to load sale price
    cardModalBody.querySelectorAll("[data-load-sale], [data-sale-preset]").forEach((el) => {
      el.addEventListener("click", () => {
        const val = Number(el.getAttribute("data-load-sale") || el.getAttribute("data-sale-preset")) || 0;
        state.calc.targetSale = val;
        const saleInput = document.getElementById("calc-sale");
        if (saleInput) saleInput.value = val;
        updateCalculatorOutput(card);
      });
    });

    // PSA Cert Checker
    const certInput = document.getElementById("psa-cert-input");
    const certFeedback = document.getElementById("cert-feedback");
    const openCertBtn = document.getElementById("open-cert-btn");

    certInput.addEventListener("input", () => {
      const digits = certInput.value.replace(/\D/g, "");
      if (digits.length < 7) {
        certFeedback.className = "cert-feedback";
        certFeedback.textContent = "";
        return;
      }
      const firstOne = Number(digits[0]);
      const isNineModern = digits.length >= 9 && /^(10|11|12|13|14|15|16)/.test(digits);
      const isEightModern = digits.length === 8 && firstOne >= 8;

      if (isNineModern || isEightModern) {
        certFeedback.className = "cert-feedback visible modern";
        certFeedback.textContent = `Cert Recente (${digits}): critério moderno rígido. Se teve PSA 7/8 parecendo limpa, há ~90% hipótese de falha de superfície.`;
      } else if (digits.length === 8 && firstOne >= 2 && firstOne <= 5) {
        certFeedback.className = "cert-feedback visible old";
        certFeedback.textContent = `Cert Antigo (${digits}, era 2xxx–5xxx): critério antigo — potencial upside se holo e cantos confirmarem impecáveis.`;
      } else {
        certFeedback.className = "cert-feedback visible modern";
        certFeedback.textContent = `Cert Intermédio (${digits}): confirmar scan HD oficial e vídeo em luz rasante antes de crack.`;
      }
    });

    openCertBtn.addEventListener("click", () => {
      const digits = certInput.value.replace(/\D/g, "");
      if (digits.length >= 7) {
        window.open(`https://www.psacard.com/cert/${digits}`, "_blank", "noopener,noreferrer");
      } else {
        certInput.focus();
      }
    });

    // Checklist persistence
    cardModalBody.querySelectorAll("[data-check-key]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const key = cb.getAttribute("data-check-key");
        if (!checkStates[card.id]) checkStates[card.id] = {};
        checkStates[card.id][key] = cb.checked;
        saveJson(STORAGE_CHECKS, checkStates);
        cb.closest(".check-pill").classList.toggle("checked", cb.checked);
      });
    });

    // Margin Calculator live inputs
    const askEl = document.getElementById("calc-ask");
    const shipEl = document.getElementById("calc-ship");
    const originEl = document.getElementById("calc-origin");
    const modeEl = document.getElementById("calc-mode");
    const platEl = document.getElementById("calc-platform");
    const saleEl = document.getElementById("calc-sale");

    const syncCalc = () => {
      state.calc.askPrice = Math.max(0, Number(askEl.value) || 0);
      state.calc.shipping = Math.max(0, Number(shipEl.value) || 0);
      state.calc.importOrigin = originEl.value;
      state.calc.mode = modeEl.value;
      state.calc.regradeCost = state.calc.mode === "regrade" ? 42 : 0;
      state.calc.platform = platEl.value;
      state.calc.targetSale = Math.max(0, Number(saleEl.value) || 0);
      updateCalculatorOutput(card);
    };

    [askEl, shipEl, originEl, modeEl, platEl, saleEl].forEach((el) => {
      el.addEventListener("input", syncCalc);
      el.addEventListener("change", syncCalc);
    });
  }

  function getVerdictIconSvg(type) {
    if (type === "buy") {
      return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px;margin-right:5px;"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>`;
    }
    if (type === "negotiate") {
      return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px;margin-right:5px;"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;
    }
    return `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="vertical-align:-2px;margin-right:5px;"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>`;
  }

  function updateCalculatorOutput(card) {
    const out = document.getElementById("calc-output-wrap");
    if (!out) return;

    const baseLanded = state.calc.askPrice + state.calc.shipping;
    const importTax = state.calc.importOrigin === "non-eu" ? baseLanded * 0.23 + 12 : 0;
    const buyAllIn = baseLanded + importTax;
    const grading = state.calc.mode === "regrade" ? state.calc.regradeCost : 0;
    const totalInvested = buyAllIn + grading;
    const feeRate = state.calc.platform === "ebay" ? 0.13 : state.calc.platform === "cardmarket" ? 0.05 : 0;
    const netRevenue = state.calc.targetSale * (1 - feeRate);
    const netProfit = netRevenue - totalInvested;
    const roi = totalInvested > 0 ? (netProfit / totalInvested) * 100 : 0;

    const fallbackMarket = card.targetExit === "PSA 9" ? card.prices.psa8 : card.prices.psa9;
    const fallbackNet = fallbackMarket * (1 - feeRate) - totalInvested;

    const safeAskTarget = Math.max(
      15,
      Math.min(card.maxBuyEU, Math.round(netRevenue * 0.72 - grading - state.calc.shipping))
    );

    let verdictType = "buy";
    let verdictTitle = "COMPRAR";
    let verdictMd = "✅ Comprar";
    let verdictText = `Dentro do teto UE (≤ ${card.maxBuyEU} €) com margem líquida forte.`;

    if (netProfit < 35 || (totalInvested >= 200 && roi < 22)) {
      if (state.calc.askPrice > safeAskTarget && netRevenue - (safeAskTarget + state.calc.shipping + grading) >= 40) {
        verdictType = "negotiate";
        verdictTitle = `NEGOCIAR ATÉ ${safeAskTarget} €`;
        verdictMd = `🟡 Negociar até ${safeAskTarget} €`;
        verdictText = `Margem atual curta face ao capital empatado. Contrapropor ≤ ${safeAskTarget} €.`;
      } else {
        verdictType = "pass";
        verdictTitle = "PASSAR";
        verdictMd = "❌ Passar";
        verdictText = "Relação lucro/capital empatado fraca ou preço já no patamar do grade acima.";
      }
    } else if (buyAllIn > card.maxBuyEU * 1.08) {
      verdictType = "negotiate";
      verdictTitle = `NEGOCIAR ATÉ ${card.maxBuyEU} €`;
      verdictMd = `🟡 Negociar até ${card.maxBuyEU} €`;
      verdictText = `Upside existe, mas estás acima do teto seguro (${card.maxBuyEU} €) — protege o downside.`;
    }

    out.innerHTML = `
      <div class="calc-results">
        <div class="calc-row">
          <span>Custo Compra All-In ${state.calc.importOrigin === "non-eu" ? "(c/ IVA+Alfândega)" : "(UE)"}</span>
          <span class="num">${formatEur(buyAllIn)}</span>
        </div>
        ${
          grading > 0
            ? `<div class="calc-row">
                <span>Grading + Envio/Seguro PSA (~2–4 meses)</span>
                <span class="num">${formatEur(grading)}</span>
              </div>`
            : ""
        }
        <div class="calc-row">
          <span>Receita Líquida (${Math.round(feeRate * 100)}% taxa)</span>
          <span class="num">${formatEur(netRevenue)}</span>
        </div>
        ${
          grading > 0
            ? `<div class="calc-row">
                <span>Cenário Base se voltar ${card.targetExit === "PSA 9" ? "PSA 8" : "PSA 9"} (${formatEur(fallbackMarket)})</span>
                <span class="num ${fallbackNet >= 0 ? "profit-pos" : "profit-neg"}">${fallbackNet >= 0 ? "+" : ""}${formatEur(fallbackNet)}</span>
              </div>`
            : ""
        }
        <div class="calc-row main">
          <span>Lucro Líquido no Alvo</span>
          <span class="num ${netProfit >= 0 ? "profit-pos" : "profit-neg"}">
            ${netProfit >= 0 ? "+" : ""}${formatEur(netProfit)} (${Math.round(roi)}%)
          </span>
        </div>
      </div>

      <div class="verdict-banner ${verdictType}">
        <div>
          <strong>${getVerdictIconSvg(verdictType)}${escapeHtml(verdictTitle)}</strong>
          <div style="margin-top:2px;color:var(--ink-muted)">${escapeHtml(verdictText)}</div>
        </div>
        <button type="button" class="btn" id="copy-analysis-btn" style="height:28px;padding:0 9px;font-size:0.72rem;">Copiar</button>
      </div>
    `;

    const copyBtn = document.getElementById("copy-analysis-btn");
    if (copyBtn) {
      copyBtn.addEventListener("click", () => {
        const md = [
          `### ${card.name} — ${card.set} ${card.number} (${card.entryTarget})`,
          `* **Custo all-in:** ${formatEur(buyAllIn)}${grading > 0 ? ` (+ ${formatEur(grading)} grading = ${formatEur(totalInvested)} total)` : ""}`,
          `* **Mercado (UE):** PSA 8 ${formatEur(card.prices.psa8)} · PSA 9 ${formatEur(card.prices.psa9)} · PSA 10 ${formatEur(card.prices.psa10)} (Gem Rate ${card.gemRate}%)`,
          `* **Alvo de venda:** ${formatEur(state.calc.targetSale)} → **Lucro líquido:** ${netProfit >= 0 ? "+" : ""}${formatEur(netProfit)} (${Math.round(roi)}%)`,
          `* **Veredicto:** ${verdictMd} — *${verdictText}*`
        ].join("\n");
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(md).then(() => {
            copyBtn.textContent = "Copiado!";
            setTimeout(() => { copyBtn.textContent = "Copiar"; }, 1400);
          });
        }
      });
    }
  }

  // =========================================================================
  // ADD CARD BY PHOTO (+ Foto -> Vercel /api/card-ai -> Auto-Save & Sync)
  // =========================================================================
  const photoDropzone = document.getElementById("photo-dropzone");
  const photoStatusBox = document.getElementById("photo-status-box");
  const photoCamInput = document.getElementById("photo-camera-input");
  const photoFileInput = document.getElementById("photo-file-input");

  function openPhotoModal() {
    photoStatusBox.style.display = "none";
    photoStatusBox.innerHTML = "";
    photoDropzone.style.display = "flex";
    photoModalOverlay.classList.add("open");
    syncBodyLock();
  }

  function closePhotoModal() {
    photoModalOverlay.classList.remove("open");
    syncBodyLock();
  }

  function compressImageToJpeg(file, maxDim, quality) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Erro ao ler ficheiro de imagem."));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("Imagem inválida."));
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) { h = Math.round((h * maxDim) / w); w = maxDim; }
            else { w = Math.round((w * maxDim) / h); h = maxDim; }
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL("image/jpeg", quality);
          resolve({
            dataUrl,
            base64: dataUrl.split(",")[1],
            mimeType: "image/jpeg"
          });
        };
        img.src = String(reader.result || "");
      };
      reader.readAsDataURL(file);
    });
  }

  function findExistingMatch(name, number) {
    const cleanName = String(name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const cleanNum = String(number || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!cleanName || !cleanNum) return null;
    return getAllCards().find((c) => {
      const cn = c.name.toLowerCase().replace(/[^a-z0-9]/g, "");
      const cnum = c.number.toLowerCase().replace(/[^a-z0-9]/g, "");
      return (cn.includes(cleanName) || cleanName.includes(cn)) && (cnum.includes(cleanNum) || cleanNum.includes(cnum));
    }) || null;
  }

  async function processPhotoAndAddCard(file) {
    if (!file || !file.type.startsWith("image/")) return;

    if (window.location.protocol === "file:") {
      photoStatusBox.style.display = "block";
      photoStatusBox.innerHTML = `<div class="alert-box">O envio de foto automático funciona no site publicado na Vercel (não em ficheiro local).</div>`;
      return;
    }

    photoDropzone.style.display = "none";
    photoStatusBox.style.display = "block";
    photoStatusBox.innerHTML = `
      <div class="pop-card" style="text-align:center;padding:24px 16px;">
        <div style="font-weight:600;color:var(--ink);font-size:0.9rem;">A identificar carta e preencher dados reais...</div>
        <div style="margin-top:6px;font-size:0.78rem;color:var(--ink-subtle)">A detetar variante, imagem HD oficial, preços UE e Gem Rate.</div>
      </div>`;

    try {
      const compressed = await compressImageToJpeg(file, 1024, 0.82);
      const thumb = await compressImageToJpeg(file, 360, 0.72);

      const resp = await fetch("/api/card-ai", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "identify",
          imageBase64: compressed.base64,
          mimeType: compressed.mimeType
        })
      });

      const data = await resp.json();
      if (!resp.ok || !data.ok || !data.card) {
        throw new Error(data.error || `Erro HTTP ${resp.status}`);
      }

      const ai = data.card;
      const existing = findExistingMatch(ai.name, ai.number);

      if (existing) {
        // Card already in Radar: update its prices with fresh AI data and open it!
        priceOverrides[existing.id] = {
          prices: ai.prices || existing.prices,
          gemRate: ai.gemRate || existing.gemRate,
          popSummary: ai.popSummary || existing.popSummary,
          maxBuyEU: ai.maxBuyEU || existing.maxBuyEU,
          maxBuyNote: ai.maxBuyNote || existing.maxBuyNote,
          updatedAt: ai.updatedAt || new Date().toISOString().slice(0, 10)
        };
        scheduleCloudPush();
        renderGrid();
        closePhotoModal();
        openCardModal(existing.id);
        return;
      }

      // Build clean new Radar card and auto-save!
      const p = ai.prices || {};
      const psa9 = Number(p.psa9) || 80;
      const psa10 = Number(p.psa10) || 400;
      const isPsa9Exit = ai.targetExit === "PSA 9";
      const entryB = isPsa9Exit ? (Number(p.psa8) || Math.round(psa9 * 0.5)) : psa9;
      const exitB = isPsa9Exit ? psa9 : psa10;
      const mult = entryB > 0 ? Number((exitB / entryB).toFixed(1)) : 1;
      const numStr = String(ai.number || "#Promo").startsWith("#") ? ai.number : `#${ai.number || "Promo"}`;
      const qBase = `${ai.name || ""} ${numStr.replace(/^#/, "")}`.trim();

      const newCard = {
        id: "custom-" + Date.now(),
        name: ai.name || "Nova Carta",
        number: numStr,
        setName: ai.setName || "Custom",
        set: ai.set || ai.setName || "Adicionada por Foto",
        year: Number(ai.year) || new Date().getFullYear(),
        era: ["sv", "swsh", "smxy", "vintage"].includes(ai.era) ? ai.era : "sv",
        lang: (ai.lang || "EN").slice(0, 2).toUpperCase(),
        category: ["modern", "bgs", "vintage"].includes(ai.category) ? ai.category : "modern",
        entryTarget: ai.entryTarget || "PSA 9 / Raw NM+",
        targetExit: isPsa9Exit ? "PSA 9" : "PSA 10",
        prices: {
          raw: Number(p.raw) || Math.round(psa9 * 0.75),
          psa8: Number(p.psa8) || Math.round(psa9 * 0.8),
          psa9,
          cgc10: Number(p.cgc10) || Math.round(psa10 * 0.6),
          psa10
        },
        entryBenchmark: entryB,
        exitBenchmark: exitB,
        multiplier: mult,
        multiplierLabel: `${mult.toFixed(1)}x (${isPsa9Exit ? "8→9" : "9→10"})`,
        gemRate: Number(ai.gemRate) || 18,
        popSummary: ai.popSummary || "Preenchido automaticamente por foto",
        liquidity: ai.liquidity || "Alta",
        maxBuyEU: Number(ai.maxBuyEU) || Math.round(entryB * 0.8),
        maxBuyNote: ai.maxBuyNote || `≤ ${Number(ai.maxBuyEU) || Math.round(entryB * 0.8)} € Vinted/UE`,
        defaultRegrade: ai.defaultRegrade !== undefined ? Boolean(ai.defaultRegrade) : true,
        alert: ai.alert || null,
        inspect: Array.isArray(ai.inspect) && ai.inspect.length ? ai.inspect : ["Confirmar superfície com vídeo em luz rasante e centering ≤ 55/45."],
        image: ai.image || thumb.dataUrl,
        updatedAt: ai.updatedAt || new Date().toISOString().slice(0, 10),
        queries: {
          vinted: qBase,
          ebay: `Pokemon ${qBase} ${ai.setName || ""}`.trim(),
          cardmarket: qBase,
          psaPop: `${ai.year || ""} Pokemon ${ai.setName || ""} ${qBase}`.trim()
        }
      };

      customCards.unshift(newCard);
      starredIds.add(newCard.id);
      scheduleCloudPush();
      populateSetFilter();
      renderGrid();
      closePhotoModal();
      openCardModal(newCard.id);
    } catch (err) {
      photoDropzone.style.display = "flex";
      photoStatusBox.innerHTML = `
        <div class="verdict-banner pass" style="margin-top:0;">
          <div>
            <strong>Não foi possível identificar a carta</strong>
            <div style="margin-top:3px;color:var(--ink-muted)">${escapeHtml(err.message || "Tenta novamente com uma foto mais nítida.")}</div>
          </div>
        </div>`;
    }
  }

  function resetAllFilters() {
    state.query = "";
    state.era = "all";
    state.setName = "all";
    state.budget = "all";
    state.focus = "all";
    searchInput.value = "";
    searchClear.classList.remove("visible");
    searchKbd.style.display = "";

    document.querySelectorAll("[data-filter-era]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-filter-era") === "all"));
    document.querySelectorAll("[data-filter-budget]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-filter-budget") === "all"));
    document.querySelectorAll("[data-filter-focus]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-filter-focus") === "all"));
    populateSetFilter();
    renderGrid();
  }

  // =========================================================================
  // GLOBAL EVENT BINDINGS
  // =========================================================================
  gridEl.addEventListener("click", (e) => {
    const starBtn = e.target.closest("[data-star]");
    if (starBtn) {
      e.stopPropagation();
      const id = starBtn.getAttribute("data-star");
      if (starredIds.has(id)) starredIds.delete(id);
      else starredIds.add(id);
      scheduleCloudPush();
      renderGrid();
      return;
    }
    const cardEl = e.target.closest(".vault-card[data-id]");
    if (cardEl) {
      openCardModal(cardEl.getAttribute("data-id"));
    }
  });

  gridEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      const cardEl = e.target.closest(".vault-card[data-id]");
      if (cardEl) {
        e.preventDefault();
        openCardModal(cardEl.getAttribute("data-id"));
      }
    }
  });

  searchInput.addEventListener("input", () => {
    state.query = searchInput.value;
    const hasVal = state.query.length > 0;
    searchClear.classList.toggle("visible", hasVal);
    searchKbd.style.display = hasVal ? "none" : "";
    renderGrid();
  });

  searchClear.addEventListener("click", () => {
    state.query = "";
    searchInput.value = "";
    searchClear.classList.remove("visible");
    searchKbd.style.display = "";
    searchInput.focus();
    renderGrid();
  });

  document.querySelectorAll("[data-filter-era]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.era = btn.getAttribute("data-filter-era");
      state.setName = "all";
      document.querySelectorAll("[data-filter-era]").forEach((b) => b.classList.toggle("active", b === btn));
      populateSetFilter();
      renderGrid();
    });
  });

  setFilterSelect.addEventListener("change", () => {
    state.setName = setFilterSelect.value;
    renderGrid();
  });

  document.querySelectorAll("[data-filter-budget]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.budget = btn.getAttribute("data-filter-budget");
      document.querySelectorAll("[data-filter-budget]").forEach((b) => b.classList.toggle("active", b === btn));
      renderGrid();
    });
  });

  document.querySelectorAll("[data-filter-focus]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.focus = btn.getAttribute("data-filter-focus");
      document.querySelectorAll("[data-filter-focus]").forEach((b) => b.classList.toggle("active", b === btn));
      renderGrid();
    });
  });

  sortSelect.addEventListener("change", () => {
    state.sortBy = sortSelect.value;
    renderGrid();
  });

  // Topbar panels
  const rulesBtn = document.getElementById("toggle-rules-btn");
  const rulesBanner = document.getElementById("rules-banner");
  const addBtn = document.getElementById("toggle-add-btn");
  const addPanel = document.getElementById("add-card-panel");

  rulesBtn.addEventListener("click", () => {
    const open = rulesBanner.classList.toggle("open");
    rulesBtn.classList.toggle("active", open);
    if (open) { addPanel.classList.remove("open"); addBtn.classList.remove("active"); }
  });

  addBtn.addEventListener("click", () => {
    const open = addPanel.classList.toggle("open");
    addBtn.classList.toggle("active", open);
    if (open) {
      rulesBanner.classList.remove("open");
      rulesBtn.classList.remove("active");
      document.getElementById("new-name").focus();
    }
  });

  // Manual Add Form
  document.getElementById("add-card-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = document.getElementById("new-name").value.trim();
    if (!name) return;
    const number = document.getElementById("new-num").value.trim() || "#Promo";
    const set = document.getElementById("new-set").value.trim() || "Alvo Personalizado";
    const era = document.getElementById("new-cat").value;
    const category = era === "vintage" ? "vintage" : era === "swsh" || era === "smxy" ? "bgs" : "modern";
    const psa9 = Number(document.getElementById("new-psa9").value) || 80;
    const psa10 = Number(document.getElementById("new-psa10").value) || 400;
    const gemRate = Number(document.getElementById("new-gem").value) || 18;
    const maxBuyEU = Number(document.getElementById("new-ceiling").value) || Math.round(psa9 * 0.8);
    const note = document.getElementById("new-inspect").value.trim() || "Confirmar superfície com vídeo em luz rasante e centering ≤ 55/45.";

    const mult = psa9 > 0 ? Number((psa10 / psa9).toFixed(1)) : 1;
    const newCard = {
      id: "custom-" + Date.now(),
      name,
      number,
      setName: set,
      set,
      year: new Date().getFullYear(),
      era,
      lang: "EN",
      category,
      entryTarget: "PSA 9 / BGS 9",
      targetExit: "PSA 10",
      prices: { raw: Math.round(psa9 * 0.78), psa8: Math.round(psa9 * 0.82), psa9, cgc10: Math.round(psa10 * 0.6), psa10 },
      entryBenchmark: psa9,
      exitBenchmark: psa10,
      multiplier: mult,
      multiplierLabel: `${mult}x (9→10)`,
      gemRate,
      popSummary: "Alvo personalizado",
      liquidity: "Alta",
      maxBuyEU,
      maxBuyNote: `≤ ${maxBuyEU} € all-in Vinted/UE`,
      defaultRegrade: true,
      alert: null,
      inspect: [note, "Verificar ausência de cross-listing do mesmo cert no eBay."],
      image: "",
      updatedAt: new Date().toISOString().slice(0, 10),
      queries: { vinted: `${name} ${number}`, ebay: `Pokemon ${name} ${number}`, cardmarket: `${name} ${number}`, psaPop: `Pokemon ${name} ${number}` }
    };

    customCards.unshift(newCard);
    starredIds.add(newCard.id);
    scheduleCloudPush();
    e.target.reset();
    addPanel.classList.remove("open");
    addBtn.classList.remove("active");
    populateSetFilter();
    renderGrid();
    openCardModal(newCard.id);
  });

  // Card Modal Controls
  document.getElementById("close-card-modal-btn").addEventListener("click", closeCardModal);
  document.getElementById("modal-prev-btn").addEventListener("click", () => stepModalCard(-1));
  document.getElementById("modal-next-btn").addEventListener("click", () => stepModalCard(1));
  cardModalOverlay.addEventListener("click", (e) => {
    if (e.target === cardModalOverlay) closeCardModal();
  });

  // Photo Modal Controls
  document.getElementById("open-photo-btn").addEventListener("click", openPhotoModal);
  document.getElementById("close-photo-modal-btn").addEventListener("click", closePhotoModal);
  photoModalOverlay.addEventListener("click", (e) => {
    if (e.target === photoModalOverlay) closePhotoModal();
  });
  document.getElementById("btn-photo-camera").addEventListener("click", () => photoCamInput.click());
  document.getElementById("btn-photo-file").addEventListener("click", () => photoFileInput.click());

  photoCamInput.addEventListener("change", (e) => {
    processPhotoAndAddCard(e.target.files?.[0]);
    e.target.value = "";
  });
  photoFileInput.addEventListener("change", (e) => {
    processPhotoAndAddCard(e.target.files?.[0]);
    e.target.value = "";
  });

  photoDropzone.addEventListener("dragover", (e) => { e.preventDefault(); photoDropzone.classList.add("dragover"); });
  photoDropzone.addEventListener("dragleave", () => photoDropzone.classList.remove("dragover"));
  photoDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    photoDropzone.classList.remove("dragover");
    processPhotoAndAddCard(e.dataTransfer?.files?.[0]);
  });

  // Ctrl+V paste image when photo modal is open (or anywhere outside inputs)
  document.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items || [];
    for (const item of items) {
      if (item.type && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file) {
          openPhotoModal();
          processPhotoAndAddCard(file);
          break;
        }
      }
    }
  });

  // Keyboard shortcuts
  document.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

    if ((e.key === "/" && !inInput) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k")) {
      e.preventDefault();
      closeCardModal();
      closePhotoModal();
      searchInput.focus();
      searchInput.select();
      return;
    }

    if (e.key === "Escape") {
      if (photoModalOverlay.classList.contains("open")) { closePhotoModal(); return; }
      if (cardModalOverlay.classList.contains("open")) { closeCardModal(); return; }
      rulesBanner.classList.remove("open");
      rulesBtn.classList.remove("active");
      addPanel.classList.remove("open");
      addBtn.classList.remove("active");
      return;
    }

    if (cardModalOverlay.classList.contains("open") && !inInput) {
      if (e.key === "ArrowLeft") { e.preventDefault(); stepModalCard(-1); }
      if (e.key === "ArrowRight") { e.preventDefault(); stepModalCard(1); }
    }
  });

  // Boot
  populateSetFilter();
  renderGrid();
  loadCloudState();
})();
