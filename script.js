/**
 * OpenLabel Desk page controller.
 *
 * Exports a single shared `App` object (`App.page`) used by BOTH the manual page
 * buttons/forms and `site-actions.js` / `site.js`, guaranteeing one set of rules,
 * deterministic safety checks, versioned state, and browser-local privacy.
 */

import {
  ALLERGEN_RULES,
  DIET_RULES,
  SITE_INFO,
  VERIFIED_PRODUCTS,
} from "./js/catalog.js";
import {
  analyzeLabel,
  checkFoodRecalls,
  createPassportReceipt,
  fetchOpenFoodFactsProduct,
  findCatalogProduct,
  listCatalogSummary,
  verifyPassportChain,
} from "./js/label-engine.js";

const VALID_ALLERGEN_IDS = new Set(ALLERGEN_RULES.map((a) => a.id));
const VALID_DIET_IDS = new Set(DIET_RULES.map((d) => d.id));

/**
 * Format today's date in ISO and readable weekday format (computed fresh each call).
 */
function formatToday() {
  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const readable = now.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return { iso: `${yyyy}-${mm}-${dd}`, readable };
}

/**
 * Deep-clone plain JSON data so callers never mutate internal state directly.
 */
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export class OpenLabelPage {
  constructor() {
    this.stateVersion = 1;
    this.profile = {
      allergens: ["peanuts", "tree_nuts"],
      diets: ["halal"],
      privateNote: "",
    };
    this.activeProduct = cloneJson(VERIFIED_PRODUCTS[0]);
    this.activeRecalls = [];
    this.lastAnalysis = analyzeLabel({
      ...this.activeProduct,
      allergens: this.profile.allergens,
      diets: this.profile.diets,
      recalls: [],
    });
    this.passports = [];
    this.lastVerification = null;
    this.isBrowser = typeof document !== "undefined" && typeof document.querySelector === "function";
  }

  /**
   * Return all valid barcode IDs in the verified catalog.
   */
  catalogBarcodes() {
    return VERIFIED_PRODUCTS.map((p) => p.barcode);
  }

  /**
   * Return all valid allergen rule IDs.
   */
  allergenIds() {
    return ALLERGEN_RULES.map((a) => a.id);
  }

  /**
   * Return all valid dietary rule IDs.
   */
  dietIds() {
    return DIET_RULES.map((d) => d.id);
  }

  /**
   * Read page facts from the HTML when present, with static catalog fallback.
   */
  readPageFacts() {
    const partnerLinks = SITE_INFO.partnerSites.map((p) => ({ ...p }));
    if (this.isBrowser) {
      const recalledAnchor = document.querySelector("#partner-recalled-link");
      if (recalledAnchor && recalledAnchor.href) {
        partnerLinks[0].url = recalledAnchor.href;
      }
    }
    return {
      siteName: SITE_INFO.name,
      tagline: SITE_INFO.tagline,
      author: SITE_INFO.author,
      mascot: SITE_INFO.mascotName,
      partnerSites: partnerLinks,
      unsupportedFeatures: [...SITE_INFO.unsupportedFeatures],
    };
  }

  /**
   * Return a clean JSON snapshot of the page state.
   * Note: `privateNote` stays browser-local and is redacted to a boolean presence flag
   * so sensitive personal household text is never leaked to external models unnecessarily.
   */
  getState() {
    const today = formatToday();
    return cloneJson({
      todayIso: today.iso,
      todayReadable: today.readable,
      stateVersion: this.stateVersion,
      profile: {
        allergens: this.profile.allergens,
        diets: this.profile.diets,
        hasPrivateLocalNote: Boolean(this.profile.privateNote),
      },
      activeProduct: {
        barcode: this.activeProduct.barcode,
        productName: this.activeProduct.productName,
        brand: this.activeProduct.brand,
        region: this.activeProduct.region,
        category: this.activeProduct.category,
        novaGroup: this.activeProduct.novaGroup,
        nutriScore: this.activeProduct.nutriScore,
        source: this.activeProduct.source,
      },
      lastAnalysis: this.lastAnalysis,
      sealedPassportsCount: this.passports.length,
      latestPassport: this.passports.length ? this.passports[this.passports.length - 1] : null,
      availableAllergens: ALLERGEN_RULES.map((a) => ({ id: a.id, label: a.label })),
      availableDiets: DIET_RULES.map((d) => ({ id: d.id, label: d.label, description: d.description })),
      catalog: listCatalogSummary(),
      pageFacts: this.readPageFacts(),
    });
  }

  /**
   * Pure read-only inspection of any barcode, catalog product, or pasted ingredient text.
   * Does NOT mutate page state or re-render the page.
   */
  async inspectProduct({
    barcode = "",
    productName = "",
    ingredientsText = "",
    tracesText = "",
    allergens,
    diets,
    liveLookup = true,
  } = {}) {
    const cleanBarcode = String(barcode || "").trim();
    const cleanName = String(productName || "").trim();
    const cleanIngredients = String(ingredientsText || "").trim();
    const cleanTraces = String(tracesText || "").trim();

    if (!cleanBarcode && !cleanIngredients && !cleanName) {
      return {
        ok: false,
        field: "barcode",
        reason: "Provide a product barcode, catalog product name, or ingredient text to inspect.",
      };
    }

    const useAllergens = Array.isArray(allergens) ? allergens : this.profile.allergens;
    const useDiets = Array.isArray(diets) ? diets : this.profile.diets;

    const badAllergen = useAllergens.find((id) => !VALID_ALLERGEN_IDS.has(id));
    if (badAllergen) {
      return {
        ok: false,
        field: "allergens",
        reason: `Unknown allergen "${badAllergen}". Supported values: ${this.allergenIds().join(", ")}.`,
      };
    }
    const badDiet = useDiets.find((id) => !VALID_DIET_IDS.has(id));
    if (badDiet) {
      return {
        ok: false,
        field: "diets",
        reason: `Unknown diet "${badDiet}". Supported values: ${this.dietIds().join(", ")}.`,
      };
    }

    let product = null;
    if (!cleanIngredients) {
      product = findCatalogProduct(cleanBarcode || cleanName);
      if (!product && cleanBarcode && liveLookup) {
        product = await fetchOpenFoodFactsProduct(cleanBarcode);
      }
      if (!product) {
        return {
          ok: false,
          field: "barcode",
          reason: `Could not find "${cleanBarcode || cleanName}" in the verified catalog or Open Food Facts live API. Try pasting the package ingredient list directly.`,
        };
      }
    } else {
      product = {
        barcode: cleanBarcode,
        productName: cleanName || "Custom Ingredient Label",
        brand: "",
        region: "Custom entry",
        category: "Custom label",
        ingredientsText: cleanIngredients,
        tracesText: cleanTraces,
        novaGroup: null,
        nutriScore: null,
        nutriments: {},
        source: "Visitor-provided ingredient text",
      };
    }

    const recallData = await checkFoodRecalls({
      productName: product.productName,
      brand: product.brand,
      barcode: product.barcode,
      liveLookup: liveLookup && Boolean(product.brand),
    });

    const analysis = analyzeLabel({
      ...product,
      allergens: useAllergens,
      diets: useDiets,
      recalls: recallData.notices,
    });

    return {
      ok: true,
      liveRecallChecked: recallData.checkedLive,
      analysis,
    };
  }

  /**
   * Reversible write: update visitor's browser-local allergen and dietary preferences,
   * re-run analysis on the active product, increment stateVersion, and re-render.
   */
  updateDietaryProfile({ allergens, diets, privateNote } = {}) {
    if (allergens !== undefined && !Array.isArray(allergens)) {
      return { ok: false, field: "allergens", reason: "Allergens must be a list of valid allergen IDs." };
    }
    if (diets !== undefined && !Array.isArray(diets)) {
      return { ok: false, field: "diets", reason: "Diets must be a list of valid diet IDs." };
    }

    const nextAllergens = allergens !== undefined ? [...new Set(allergens)] : [...this.profile.allergens];
    const nextDiets = diets !== undefined ? [...new Set(diets)] : [...this.profile.diets];

    const badAllergen = nextAllergens.find((id) => !VALID_ALLERGEN_IDS.has(id));
    if (badAllergen) {
      return {
        ok: false,
        field: "allergens",
        reason: `Unknown allergen "${badAllergen}". Supported values: ${this.allergenIds().join(", ")}.`,
      };
    }
    const badDiet = nextDiets.find((id) => !VALID_DIET_IDS.has(id));
    if (badDiet) {
      return {
        ok: false,
        field: "diets",
        reason: `Unknown diet "${badDiet}". Supported values: ${this.dietIds().join(", ")}.`,
      };
    }
    if (privateNote !== undefined && String(privateNote).length > 160) {
      return {
        ok: false,
        field: "privateNote",
        reason: "Private household note must be 160 characters or fewer.",
      };
    }

    this.profile.allergens = nextAllergens;
    this.profile.diets = nextDiets;
    if (privateNote !== undefined) {
      this.profile.privateNote = String(privateNote).trim();
    }
    this.stateVersion += 1;
    this.lastAnalysis = analyzeLabel({
      ...this.activeProduct,
      allergens: this.profile.allergens,
      diets: this.profile.diets,
      recalls: this.activeRecalls,
    });
    this.clearRefusalMessage();
    this.render();

    return {
      ok: true,
      stateVersion: this.stateVersion,
      profile: {
        allergens: [...this.profile.allergens],
        diets: [...this.profile.diets],
        hasPrivateLocalNote: Boolean(this.profile.privateNote),
      },
      verdict: this.lastAnalysis.verdict,
      verdictLabel: this.lastAnalysis.verdictLabel,
      activeProduct: this.activeProduct.productName,
    };
  }

  /**
   * Reversible write: load a barcode, catalog product, or custom ingredient label into
   * the visible workbench, re-compute deterministic analysis, and increment stateVersion.
   */
  async loadProductToDesk({
    barcode = "",
    productName = "",
    ingredientsText = "",
    tracesText = "",
    liveLookup = true,
  } = {}) {
    const inspected = await this.inspectProduct({
      barcode,
      productName,
      ingredientsText,
      tracesText,
      allergens: this.profile.allergens,
      diets: this.profile.diets,
      liveLookup,
    });
    if (!inspected.ok) {
      return inspected;
    }

    const a = inspected.analysis;
    const catMatch = !ingredientsText ? findCatalogProduct(barcode || productName) : null;
    this.activeProduct = catMatch
      ? cloneJson(catMatch)
      : {
          barcode: a.barcode,
          productName: a.productName,
          brand: a.brand,
          region: "Inspected entry",
          category: "Inspected product",
          ingredientsText: a.ingredientsText,
          tracesText: a.tracesText,
          novaGroup: a.novaGroup,
          nutriScore: a.nutriScore,
          nutriments: cloneJson(a.nutriments),
          source: a.source,
        };
    this.activeRecalls = cloneJson(a.recallNotices);
    this.lastAnalysis = a;
    this.stateVersion += 1;
    this.clearRefusalMessage();
    this.render();

    return {
      ok: true,
      stateVersion: this.stateVersion,
      analysis: cloneJson(a),
    };
  }

  /**
   * Read-only validation check for the irreversible `seal_safety_passport` action.
   * Called BOTH by `site.js` before opening the confirmation dialog AND by
   * `sealSafetyPassport()` before mutating state.
   */
  checkSealPassport({ holderLabel, note = "", expectedVersion } = {}) {
    const cleanHolder = String(holderLabel || "").trim();
    const cleanNote = String(note || "").trim();

    if (!this.lastAnalysis || !this.lastAnalysis.ingredientsText) {
      return {
        ok: false,
        field: "product",
        reason: "Load or inspect a product with ingredient text before sealing a Safety Passport.",
      };
    }
    if (!cleanHolder) {
      return {
        ok: false,
        field: "holderLabel",
        reason: "Provide a holder or household label (for example, 'Family Pantry' or your name) to seal this passport.",
      };
    }
    if (cleanHolder.length > 80) {
      return {
        ok: false,
        field: "holderLabel",
        reason: "Holder label must be 80 characters or fewer.",
      };
    }
    if (cleanNote.length > 200) {
      return {
        ok: false,
        field: "note",
        reason: "Passport note must be 200 characters or fewer.",
      };
    }
    if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion !== this.stateVersion) {
      return {
        ok: false,
        field: "expectedVersion",
        reason: `The desk state changed (expected version ${expectedVersion}, current version ${this.stateVersion}). Read the latest desk state first and review the updated verdict before sealing.`,
      };
    }

    const conflicts = [
      ...this.lastAnalysis.allergenFindings.map((f) => `${f.label} (${f.severity})`),
      ...this.lastAnalysis.dietFindings.filter((f) => f.severity !== "clear").map((f) => `${f.label} (${f.severity})`),
      ...this.lastAnalysis.recallNotices.map((r) => `Recall ${r.recallId}`),
    ];

    return {
      ok: true,
      holderLabel: cleanHolder,
      note: cleanNote,
      productName: this.lastAnalysis.productName,
      barcode: this.lastAnalysis.barcode || "custom-label",
      verdictLabel: this.lastAnalysis.verdictLabel,
      checkedRules: [
        ...this.profile.allergens.map((id) => ALLERGEN_RULES.find((a) => a.id === id)?.label || id),
        ...this.profile.diets.map((id) => DIET_RULES.find((d) => d.id === id)?.label || id),
      ].join(", ") || "General additive & recall screening",
      conflictSummary: conflicts.length ? conflicts.join("; ") : "No conflicts matched",
      nextPassportId: `OLP-${String(this.passports.length + 1).padStart(4, "0")}`,
    };
  }

  /**
   * Irreversible action: append a Web Crypto SHA-256 hash-chained Safety Passport to
   * the session ledger after visitor confirmation.
   */
  async sealSafetyPassport(args = {}) {
    const check = this.checkSealPassport(args);
    if (!check.ok) {
      return check;
    }

    const previousHash = this.passports.length
      ? this.passports[this.passports.length - 1].sha256
      : "GENESIS";

    const receipt = await createPassportReceipt({
      analysis: this.lastAnalysis,
      holderLabel: check.holderLabel,
      note: check.note,
      previousHash,
      passportNumber: this.passports.length + 1,
    });

    this.passports.push(receipt);
    this.stateVersion += 1;
    this.lastVerification = await verifyPassportChain(this.passports);
    this.clearRefusalMessage();
    this.render();

    return {
      ok: true,
      stateVersion: this.stateVersion,
      passport: cloneJson(receipt),
      chainValid: this.lastVerification.valid,
    };
  }

  /**
   * Verify the entire hash-chained Safety Passport ledger in the browser.
   */
  async verifyLedger() {
    this.lastVerification = await verifyPassportChain(this.passports);
    this.renderPassportLedger();
    return cloneJson(this.lastVerification);
  }

  /**
   * Clear visible error banners without stealing focus.
   */
  clearRefusalMessage() {
    if (!this.isBrowser) return;
    for (const id of ["#lookup-error", "#passport-error"]) {
      const el = document.querySelector(id);
      if (el) el.textContent = "";
    }
  }

  /**
   * Initialize manual DOM controls and perform first render.
   */
  mountDom() {
    if (!this.isBrowser) return;

    this.renderCatalogButtons();
    this.renderProfileControls();
    this.render();

    const lookupForm = document.querySelector("#lookup-form");
    if (lookupForm) {
      lookupForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const barcodeInput = document.querySelector("#barcode-input");
        const nameInput = document.querySelector("#custom-name-input");
        const ingInput = document.querySelector("#ingredients-input");
        const tracesInput = document.querySelector("#traces-input");
        const errEl = document.querySelector("#lookup-error");
        const btn = document.querySelector("#lookup-submit");
        if (btn) btn.disabled = true;
        if (errEl) errEl.textContent = "";
        try {
          const res = await this.loadProductToDesk({
            barcode: barcodeInput ? barcodeInput.value : "",
            productName: nameInput ? nameInput.value : "",
            ingredientsText: ingInput ? ingInput.value : "",
            tracesText: tracesInput ? tracesInput.value : "",
            liveLookup: true,
          });
          if (!res.ok && errEl) {
            errEl.textContent = res.reason;
          }
        } finally {
          if (btn) btn.disabled = false;
        }
      });
    }

    const privateNoteInput = document.querySelector("#private-note-input");
    if (privateNoteInput) {
      privateNoteInput.addEventListener("input", () => {
        this.updateDietaryProfile({ privateNote: privateNoteInput.value });
      });
    }

    const passportForm = document.querySelector("#passport-form");
    if (passportForm) {
      passportForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const holderEl = document.querySelector("#passport-holder-input");
        const noteEl = document.querySelector("#passport-note-input");
        const errEl = document.querySelector("#passport-error");
        if (errEl) errEl.textContent = "";
        const res = await this.sealSafetyPassport({
          holderLabel: holderEl ? holderEl.value : "",
          note: noteEl ? noteEl.value : "",
          expectedVersion: this.stateVersion,
        });
        if (!res.ok) {
          if (errEl) errEl.textContent = res.reason;
          return;
        }
        if (noteEl) noteEl.value = "";
      });
    }

    const verifyBtn = document.querySelector("#verify-ledger-btn");
    if (verifyBtn) {
      verifyBtn.addEventListener("click", () => {
        void this.verifyLedger();
      });
    }

    const exportBtn = document.querySelector("#export-ledger-btn");
    if (exportBtn) {
      exportBtn.addEventListener("click", () => {
        if (!this.passports.length) return;
        const blob = new Blob(
          [JSON.stringify({ site: SITE_INFO.name, exportedAt: new Date().toISOString(), passports: this.passports }, null, 2)],
          { type: "application/json" },
        );
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "openlabel-safety-passports.json";
        a.click();
        URL.revokeObjectURL(url);
      });
    }

    const copyEmbedBtn = document.querySelector("#copy-embed-btn");
    if (copyEmbedBtn) {
      copyEmbedBtn.addEventListener("click", async () => {
        const snippetEl = document.querySelector("#embed-snippet");
        if (snippetEl && navigator.clipboard) {
          await navigator.clipboard.writeText(snippetEl.textContent || "");
          copyEmbedBtn.textContent = "Copied!";
          setTimeout(() => {
            copyEmbedBtn.textContent = "Copy embed snippet";
          }, 1600);
        }
      });
    }
  }

  renderCatalogButtons() {
    const grid = document.querySelector("#sample-products-grid");
    if (!grid) return;
    grid.textContent = "";
    for (const item of VERIFIED_PRODUCTS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sample-chip";
      btn.dataset.barcode = item.barcode;

      const name = document.createElement("span");
      name.className = "sample-chip-name";
      name.textContent = item.productName;

      const meta = document.createElement("span");
      meta.className = "sample-chip-meta";
      meta.textContent = `${item.brand} · ${item.barcode}`;

      btn.append(name, meta);
      btn.addEventListener("click", () => {
        const barcodeInput = document.querySelector("#barcode-input");
        const ingInput = document.querySelector("#ingredients-input");
        const nameInput = document.querySelector("#custom-name-input");
        const tracesInput = document.querySelector("#traces-input");
        if (barcodeInput) barcodeInput.value = item.barcode;
        if (ingInput) ingInput.value = "";
        if (nameInput) nameInput.value = "";
        if (tracesInput) tracesInput.value = "";
        void this.loadProductToDesk({ barcode: item.barcode, liveLookup: false });
      });
      grid.append(btn);
    }
  }

  renderProfileControls() {
    const allergenBox = document.querySelector("#allergen-toggles");
    if (allergenBox) {
      allergenBox.textContent = "";
      for (const rule of ALLERGEN_RULES) {
        const label = document.createElement("label");
        label.className = "toggle-pill";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = rule.id;
        cb.checked = this.profile.allergens.includes(rule.id);
        cb.addEventListener("change", () => {
          const current = new Set(this.profile.allergens);
          if (cb.checked) current.add(rule.id);
          else current.delete(rule.id);
          this.updateDietaryProfile({ allergens: [...current] });
        });
        const span = document.createElement("span");
        span.textContent = rule.label;
        label.append(cb, span);
        allergenBox.append(label);
      }
    }

    const dietBox = document.querySelector("#diet-toggles");
    if (dietBox) {
      dietBox.textContent = "";
      for (const rule of DIET_RULES) {
        const label = document.createElement("label");
        label.className = "toggle-pill";
        label.title = rule.description;
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.value = rule.id;
        cb.checked = this.profile.diets.includes(rule.id);
        cb.addEventListener("change", () => {
          const current = new Set(this.profile.diets);
          if (cb.checked) current.add(rule.id);
          else current.delete(rule.id);
          this.updateDietaryProfile({ diets: [...current] });
        });
        const span = document.createElement("span");
        span.textContent = rule.label;
        label.append(cb, span);
        dietBox.append(label);
      }
    }
  }

  syncProfileCheckboxes() {
    const allergenCbs = document.querySelectorAll("#allergen-toggles input[type='checkbox']");
    for (const cb of allergenCbs) {
      cb.checked = this.profile.allergens.includes(cb.value);
    }
    const dietCbs = document.querySelectorAll("#diet-toggles input[type='checkbox']");
    for (const cb of dietCbs) {
      cb.checked = this.profile.diets.includes(cb.value);
    }
  }

  render() {
    if (!this.isBrowser) return;
    this.syncProfileCheckboxes();

    const a = this.lastAnalysis;
    const versionEl = document.querySelector("#state-version-badge");
    if (versionEl) {
      versionEl.textContent = `State v${this.stateVersion}`;
    }

    const verdictBanner = document.querySelector("#verdict-banner");
    if (verdictBanner) {
      verdictBanner.className = `verdict-banner verdict-${a.verdict.toLowerCase()}`;
    }
    const verdictTitle = document.querySelector("#verdict-title");
    if (verdictTitle) verdictTitle.textContent = a.verdictLabel;

    const verdictSubtitle = document.querySelector("#verdict-subtitle");
    if (verdictSubtitle) {
      verdictSubtitle.textContent = `${a.productName}${a.brand ? ` · ${a.brand}` : ""}${a.barcode ? ` · Barcode ${a.barcode}` : ""}`;
    }

    const houndSpeech = document.querySelector("#hound-speech");
    if (houndSpeech) {
      if (a.verdict === "CONFLICT_DETECTED") {
        houndSpeech.textContent = `Woof! Sniffed ${a.metrics.trackedAllergenConflicts + a.metrics.dietConflicts + a.metrics.recallMatches} direct conflict(s) on this label.`;
      } else if (a.verdict === "CAUTION_TRACES") {
        houndSpeech.textContent = "Heads up! Found traces or source-dependent ingredients to double-check.";
      } else if (a.verdict === "NO_CONFLICT_FOUND") {
        houndSpeech.textContent = "No tracked conflicts matched in declared text — always verify the physical box.";
      } else {
        houndSpeech.textContent = "Paste an ingredient label or pick a barcode for me to sniff!";
      }
    }

    const sourceEl = document.querySelector("#result-source");
    if (sourceEl) sourceEl.textContent = a.source;

    const nutriEl = document.querySelector("#result-scores");
    if (nutriEl) {
      nutriEl.textContent = "";
      const pills = [
        a.nutriScore ? `Nutri-Score ${a.nutriScore}` : "Nutri-Score N/A",
        a.novaGroup ? `NOVA Group ${a.novaGroup}` : "NOVA N/A",
        a.nutriments.sugarG100g !== null ? `Sugar ${a.nutriments.sugarG100g}g/100g` : null,
        a.nutriments.sodiumMg100g !== null ? `Sodium ${a.nutriments.sodiumMg100g}mg/100g` : null,
      ].filter(Boolean);
      for (const text of pills) {
        const span = document.createElement("span");
        span.className = "metric-pill";
        span.textContent = text;
        nutriEl.append(span);
      }
    }

    const ingEl = document.querySelector("#result-ingredients");
    if (ingEl) ingEl.textContent = a.ingredientsText || "No ingredient text provided.";

    const traceEl = document.querySelector("#result-traces");
    if (traceEl) traceEl.textContent = a.tracesText || "None declared.";

    this.renderFindingsList("#allergen-findings", a.allergenFindings, (f) => ({
      title: `${f.label} — ${f.severity.toUpperCase()}`,
      body: f.explanation,
      tone: f.severity,
    }), "No tracked allergens matched in declared ingredients or trace lines.");

    this.renderFindingsList("#diet-findings", a.dietFindings, (f) => ({
      title: `${f.label} — ${f.severity.toUpperCase()}`,
      body: f.explanation,
      tone: f.severity,
    }), "Select one or more dietary frameworks in your local profile above.");

    this.renderFindingsList("#additive-findings", a.additiveFindings, (f) => ({
      title: `${f.code} (${f.matchedTerms.join(", ")})`,
      body: f.note,
      tone: f.severity,
    }), "No flagged E-number advisories matched.");

    this.renderFindingsList("#recall-findings", a.recallNotices, (r) => ({
      title: `${r.recallId} · ${r.classification}`,
      body: `${r.productDescription} — ${r.reason} (${r.source})`,
      tone: "conflict",
    }), "No matching recall notices found in checked sources.");

    this.renderAuditChart(a.metrics);
    this.renderLiveEmbedPreview(a);
    this.renderPassportLedger();

    // Highlight active sample chip
    const chips = document.querySelectorAll(".sample-chip");
    for (const chip of chips) {
      chip.classList.toggle("active", Boolean(a.barcode && chip.dataset.barcode === a.barcode));
    }
  }

  renderFindingsList(selector, items, mapItem, emptyText) {
    const container = document.querySelector(selector);
    if (!container) return;
    container.textContent = "";
    if (!items || !items.length) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent = emptyText;
      container.append(p);
      return;
    }
    for (const item of items) {
      const info = mapItem(item);
      const card = document.createElement("div");
      card.className = `finding-card tone-${info.tone}`;
      const strong = document.createElement("strong");
      strong.textContent = info.title;
      const p = document.createElement("p");
      p.textContent = info.body;
      card.append(strong, p);
      container.append(card);
    }
  }

  renderAuditChart(metrics) {
    const chart = document.querySelector("#audit-chart");
    if (!chart) return;
    chart.textContent = "";
    const rows = [
      { label: "Allergen Conflicts", value: metrics.trackedAllergenConflicts, color: "#DC2626" },
      { label: "Allergen Traces", value: metrics.trackedAllergenTraces, color: "#D97706" },
      { label: "Diet Conflicts", value: metrics.dietConflicts, color: "#B91C1C" },
      { label: "Diet Cautions", value: metrics.dietCautions, color: "#B45309" },
      { label: "Flagged Additives", value: metrics.flaggedAdditives, color: "#0F766E" },
      { label: "Recall Matches", value: metrics.recallMatches, color: "#991B1B" },
    ];
    const max = Math.max(3, ...rows.map((r) => r.value));
    for (const row of rows) {
      const wrap = document.createElement("div");
      wrap.className = "chart-row";
      const lbl = document.createElement("span");
      lbl.className = "chart-label";
      lbl.textContent = row.label;
      const track = document.createElement("div");
      track.className = "chart-track";
      const fill = document.createElement("div");
      fill.className = "chart-fill";
      fill.style.width = `${Math.min(100, Math.round((row.value / max) * 100))}%`;
      fill.style.background = row.color;
      track.append(fill);
      const val = document.createElement("span");
      val.className = "chart-val";
      val.textContent = String(row.value);
      wrap.append(lbl, track, val);
      chart.append(wrap);
    }
  }

  renderLiveEmbedPreview(analysis) {
    const preview = document.querySelector("#live-badge-preview");
    const snippet = document.querySelector("#embed-snippet");
    const allergensAttr = this.profile.allergens.join(",");
    const dietsAttr = this.profile.diets.join(",");
    const barcodeAttr = analysis.barcode || "3017620422003";

    if (preview) {
      preview.setAttribute("barcode", barcodeAttr);
      preview.setAttribute("allergens", allergensAttr);
      preview.setAttribute("diets", dietsAttr);
    }
    if (snippet) {
      snippet.textContent =
        `<script type="module" src="https://wildanhabibie.github.io/openlabel-desk/js/openlabel-badge.js"></script>\n` +
        `<openlabel-badge barcode="${barcodeAttr}" allergens="${allergensAttr}" diets="${dietsAttr}"></openlabel-badge>`;
    }
  }

  renderPassportLedger() {
    const listEl = document.querySelector("#passport-list");
    const statusEl = document.querySelector("#ledger-verify-status");
    if (statusEl) {
      if (!this.passports.length) {
        statusEl.textContent = "No Safety Passports sealed yet in this browser session.";
      } else if (this.lastVerification) {
        statusEl.textContent = this.lastVerification.valid
          ? `SHA-256 chain verified (${this.lastVerification.count} sealed passport${this.lastVerification.count > 1 ? "s" : ""}, 0 tampering detected).`
          : "WARNING: Hash chain mismatch detected!";
      }
    }
    if (!listEl) return;
    listEl.textContent = "";
    for (const rec of [...this.passports].reverse()) {
      const card = document.createElement("article");
      card.className = "passport-card";

      const head = document.createElement("div");
      head.className = "passport-head";
      const idBadge = document.createElement("span");
      idBadge.className = "passport-id";
      idBadge.textContent = `${rec.passportId} · ${rec.verdictLabel}`;
      const time = document.createElement("span");
      time.className = "passport-time";
      time.textContent = rec.createdAt.replace("T", " ").slice(0, 19) + " UTC";
      head.append(idBadge, time);

      const summary = document.createElement("p");
      summary.className = "passport-summary";
      summary.textContent = `${rec.productName} (${rec.barcode}) — Holder: ${rec.holderLabel}. Findings: ${rec.conflictSummary}.`;

      const hash = document.createElement("code");
      hash.className = "passport-hash";
      hash.textContent = `SHA-256: ${rec.sha256}`;

      card.append(head, summary, hash);
      if (rec.note) {
        const note = document.createElement("p");
        note.className = "passport-note";
        note.textContent = `Note: ${rec.note}`;
        card.append(note);
      }
      listEl.append(card);
    }
  }
}

export class App {
  static page = new OpenLabelPage();
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => App.page.mountDom());
  } else {
    App.page.mountDom();
  }
}
