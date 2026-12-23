/**
 * Deterministic food label, allergen, dietary, additive, and recall audit engine
 * plus Web Crypto SHA-256 hash-chained Safety Passport sealing & verification.
 *
 * Pure ES module (no DOM dependencies) shared across the main page, bridge frame,
 * Web Component (<openlabel-badge>), and Node tests.
 */

import {
  ADDITIVE_ADVISORIES,
  ALLERGEN_RULES,
  DIET_RULES,
  REFERENCE_RECALLS,
  VERIFIED_PRODUCTS,
} from "./catalog.js";

/**
 * Normalize text for case-insensitive phrase matching while preserving original quotes.
 */
function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

/**
 * Escape special regex characters in a keyword.
 */
function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Find exact verbatim matches of any keyword in text with word-boundary safety.
 */
function findVerbatimMatches(text, keywords) {
  const source = normalizeText(text);
  if (!source || !keywords || !keywords.length) {
    return [];
  }
  const matches = [];
  const seen = new Set();
  for (const kw of keywords) {
    const regex = new RegExp(`(?<![a-z0-9])${escapeRegex(kw)}(?![a-z0-9])`, "gi");
    const found = source.match(regex);
    if (found && found.length) {
      const exact = found[0];
      const key = exact.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        matches.push(exact);
      }
    }
  }
  return matches;
}

/**
 * Look up a product in the verified offline reference catalog by exact barcode or fuzzy name.
 */
export function findCatalogProduct(query) {
  const clean = normalizeText(query);
  if (!clean) {
    return null;
  }
  const digits = clean.replace(/[^0-9]/g, "");
  if (digits.length >= 8) {
    const exact = VERIFIED_PRODUCTS.find((p) => p.barcode === digits);
    if (exact) {
      return { ...exact, nutriments: { ...exact.nutriments } };
    }
  }
  const lower = clean.toLowerCase();
  const byName = VERIFIED_PRODUCTS.find(
    (p) =>
      p.productName.toLowerCase().includes(lower) ||
      p.brand.toLowerCase().includes(lower) ||
      p.barcode === clean,
  );
  return byName ? { ...byName, nutriments: { ...byName.nutriments } } : null;
}

/**
 * List all catalog products as compact public summaries.
 */
export function listCatalogSummary() {
  return VERIFIED_PRODUCTS.map((p) => ({
    barcode: p.barcode,
    productName: p.productName,
    brand: p.brand,
    region: p.region,
    category: p.category,
    novaGroup: p.novaGroup,
    nutriScore: p.nutriScore,
  }));
}

/**
 * Fetch live product metadata from Open Food Facts v2 CORS API.
 * Returns null cleanly on network failure, timeout, or product not found.
 */
export async function fetchOpenFoodFactsProduct(barcode, timeoutMs = 6000) {
  const digits = String(barcode || "").replace(/[^0-9]/g, "");
  if (digits.length < 8 || digits.length > 14 || typeof fetch !== "function") {
    return null;
  }
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const url =
      `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(digits)}.json` +
      "?fields=product_name,brands,ingredients_text,allergens,traces,nova_group,nutriscore_grade,nutriments,categories,countries";
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: controller ? controller.signal : undefined,
    });
    if (!res.ok) {
      return null;
    }
    const data = await res.json();
    if (!data || data.status !== 1 || !data.product) {
      return null;
    }
    const p = data.product;
    const nut = p.nutriments || {};
    const sodiumMg =
      typeof nut.sodium_100g === "number"
        ? Math.round(nut.sodium_100g * 1000)
        : typeof nut.salt_100g === "number"
          ? Math.round(nut.salt_100g * 400)
          : null;
    return {
      barcode: digits,
      productName: normalizeText(p.product_name) || `Product ${digits}`,
      brand: normalizeText(p.brands) || "Unknown brand",
      region: normalizeText(p.countries) || "Open Food Facts",
      category: normalizeText(p.categories).split(",")[0] || "Packaged food",
      ingredientsText: normalizeText(p.ingredients_text),
      tracesText: normalizeText([p.allergens, p.traces].filter(Boolean).join("; ")),
      novaGroup: typeof p.nova_group === "number" ? p.nova_group : null,
      nutriScore: p.nutriscore_grade ? String(p.nutriscore_grade).toUpperCase() : null,
      nutriments: {
        energyKcal100g: typeof nut["energy-kcal_100g"] === "number" ? Math.round(nut["energy-kcal_100g"]) : null,
        sugarG100g: typeof nut.sugars_100g === "number" ? Number(nut.sugars_100g.toFixed(1)) : null,
        sodiumMg100g: sodiumMg,
        saturatedFatG100g:
          typeof nut["saturated-fat_100g"] === "number" ? Number(nut["saturated-fat_100g"].toFixed(1)) : null,
      },
      source: `Open Food Facts live API (https://world.openfoodfacts.org/product/${digits})`,
    };
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Check reference recalls and optionally live U.S. openFDA Food Enforcement recalls.
 */
export async function checkFoodRecalls({ productName, brand, barcode, liveLookup = false, timeoutMs = 4500 }) {
  const haystack = normalizeText([productName, brand, barcode].filter(Boolean).join(" ")).toLowerCase();
  const matched = [];
  for (const notice of REFERENCE_RECALLS) {
    if (notice.matchKeywords.some((kw) => haystack.includes(kw))) {
      matched.push({ ...notice });
    }
  }
  if (!liveLookup || typeof fetch !== "function" || !brand || brand === "Unknown brand") {
    return { checkedLive: false, notices: matched };
  }
  const term = normalizeText(brand).split(/[,/]/)[0].trim();
  if (term.length < 3) {
    return { checkedLive: false, notices: matched };
  }
  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const q = encodeURIComponent(`product_description:"${term}" AND status:"Ongoing"`);
    const url = `https://api.fda.gov/food/enforcement.json?search=${q}&limit=2`;
    const res = await fetch(url, { signal: controller ? controller.signal : undefined });
    if (!res.ok) {
      return { checkedLive: true, notices: matched };
    }
    const data = await res.json();
    const results = Array.isArray(data.results) ? data.results : [];
    for (const row of results) {
      matched.push({
        recallId: row.recall_number || "openFDA",
        productDescription: normalizeText(row.product_description).slice(0, 180),
        reason: normalizeText(row.reason_for_recall).slice(0, 220),
        classification: row.classification || "Unclassified",
        reportDate: row.report_date || "",
        source: "U.S. FDA openFDA Food Enforcement API (ongoing)",
        url: "https://api.fda.gov/food/enforcement.json",
      });
    }
    return { checkedLive: true, notices: matched };
  } catch {
    return { checkedLive: false, notices: matched };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Deterministic label audit. Code — never an LLM — assigns every verdict and quotes
 * verbatim evidence directly from the ingredient and trace declarations.
 */
export function analyzeLabel({
  productName = "Custom Ingredient Label",
  barcode = "",
  brand = "",
  ingredientsText = "",
  tracesText = "",
  novaGroup = null,
  nutriScore = null,
  nutriments = {},
  source = "Visitor-provided label text",
  allergens = [],
  diets = [],
  recalls = [],
}) {
  const cleanIngredients = normalizeText(ingredientsText);
  const cleanTraces = normalizeText(tracesText);
  const selectedAllergens = Array.isArray(allergens) ? allergens : [];
  const selectedDiets = Array.isArray(diets) ? diets : [];

  const allergenFindings = [];
  const allDetectedAllergens = [];

  for (const rule of ALLERGEN_RULES) {
    const directMatches = findVerbatimMatches(cleanIngredients, rule.keywords);
    const traceMatches = findVerbatimMatches(cleanTraces, rule.keywords);
    const isTracked = selectedAllergens.includes(rule.id);

    if (directMatches.length || traceMatches.length) {
      allDetectedAllergens.push({
        id: rule.id,
        label: rule.label,
        directMatches,
        traceMatches,
        trackedByVisitor: isTracked,
      });
    }

    if (isTracked && (directMatches.length || traceMatches.length)) {
      allergenFindings.push({
        id: rule.id,
        label: rule.label,
        severity: directMatches.length ? "conflict" : "caution",
        directMatches,
        traceMatches,
        explanation: directMatches.length
          ? `Direct match in ingredients: "${directMatches.join('", "')}".`
          : `Declared in trace/advisory line: "${traceMatches.join('", "')}".`,
      });
    }
  }

  const dietFindings = [];
  for (const dietId of selectedDiets) {
    const rule = DIET_RULES.find((d) => d.id === dietId);
    if (!rule) continue;

    const hardMatches = findVerbatimMatches(cleanIngredients, rule.hardConflictKeywords);
    const cautionMatches = findVerbatimMatches(cleanIngredients, rule.cautionKeywords);
    const traceHard = findVerbatimMatches(cleanTraces, rule.hardConflictKeywords);
    const numericFlags = [];

    if (
      typeof rule.maxSodiumMgPer100g === "number" &&
      typeof nutriments.sodiumMg100g === "number" &&
      nutriments.sodiumMg100g > rule.maxSodiumMgPer100g
    ) {
      numericFlags.push(`Sodium is ${nutriments.sodiumMg100g} mg/100g (threshold <= ${rule.maxSodiumMgPer100g} mg/100g).`);
    }
    if (
      typeof rule.maxSugarGPer100g === "number" &&
      typeof nutriments.sugarG100g === "number" &&
      nutriments.sugarG100g > rule.maxSugarGPer100g
    ) {
      numericFlags.push(`Sugar is ${nutriments.sugarG100g} g/100g (threshold <= ${rule.maxSugarGPer100g} g/100g).`);
    }

    if (hardMatches.length || numericFlags.length) {
      dietFindings.push({
        id: rule.id,
        label: rule.label,
        severity: "conflict",
        matchedTerms: hardMatches,
        cautionTerms: cautionMatches,
        numericFlags,
        explanation: [
          hardMatches.length ? `Matched restricted terms: "${hardMatches.join('", "')}".` : "",
          ...numericFlags,
        ]
          .filter(Boolean)
          .join(" "),
      });
    } else if (cautionMatches.length || traceHard.length) {
      dietFindings.push({
        id: rule.id,
        label: rule.label,
        severity: "caution",
        matchedTerms: traceHard,
        cautionTerms: cautionMatches,
        numericFlags: [],
        explanation: [
          cautionMatches.length
            ? `Ambiguous/source-dependent ingredients require package certification check: "${cautionMatches.join('", "')}".`
            : "",
          traceHard.length ? `Trace line mentions: "${traceHard.join('", "')}".` : "",
        ]
          .filter(Boolean)
          .join(" "),
      });
    } else {
      dietFindings.push({
        id: rule.id,
        label: rule.label,
        severity: "clear",
        matchedTerms: [],
        cautionTerms: [],
        numericFlags: [],
        explanation: cleanIngredients
          ? "No conflicting terms matched in the declared ingredient text. Always verify physical packaging for certification seals."
          : "Ingredient text missing; cannot verify compliance.",
      });
    }
  }

  const additiveFindings = [];
  for (const adv of ADDITIVE_ADVISORIES) {
    const matched = findVerbatimMatches(cleanIngredients, adv.names);
    if (matched.length) {
      additiveFindings.push({
        code: adv.code,
        severity: adv.severity,
        matchedTerms: matched,
        note: adv.note,
      });
    }
  }

  const recallNotices = Array.isArray(recalls) ? recalls : [];
  const hasHardConflict =
    recallNotices.length > 0 ||
    allergenFindings.some((f) => f.severity === "conflict") ||
    dietFindings.some((f) => f.severity === "conflict");
  const hasCaution =
    allergenFindings.some((f) => f.severity === "caution") ||
    dietFindings.some((f) => f.severity === "caution") ||
    additiveFindings.some((f) => f.severity === "conflict" || f.severity === "caution");

  let verdict = "NO_CONFLICT_FOUND";
  let verdictLabel = "No Conflict Found (Verify Packaging)";
  if (!cleanIngredients) {
    verdict = "INSUFFICIENT_DATA";
    verdictLabel = "Insufficient Ingredient Data";
  } else if (hasHardConflict) {
    verdict = "CONFLICT_DETECTED";
    verdictLabel = "Conflict / Hazard Detected";
  } else if (hasCaution) {
    verdict = "CAUTION_TRACES";
    verdictLabel = "Caution — Traces or Source Verification Needed";
  }

  // Deterministic quantitative metrics for UI visualization (0–100 scale, never invented)
  const metrics = {
    trackedAllergenConflicts: allergenFindings.filter((f) => f.severity === "conflict").length,
    trackedAllergenTraces: allergenFindings.filter((f) => f.severity === "caution").length,
    dietConflicts: dietFindings.filter((f) => f.severity === "conflict").length,
    dietCautions: dietFindings.filter((f) => f.severity === "caution").length,
    flaggedAdditives: additiveFindings.filter((f) => f.severity !== "info").length,
    recallMatches: recallNotices.length,
    totalDetectedAllergens: allDetectedAllergens.length,
  };

  return {
    productName: normalizeText(productName) || "Custom Ingredient Label",
    barcode: normalizeText(barcode),
    brand: normalizeText(brand),
    source: normalizeText(source),
    novaGroup: novaGroup ?? null,
    nutriScore: nutriScore || null,
    nutriments: {
      energyKcal100g: nutriments.energyKcal100g ?? null,
      sugarG100g: nutriments.sugarG100g ?? null,
      sodiumMg100g: nutriments.sodiumMg100g ?? null,
      saturatedFatG100g: nutriments.saturatedFatG100g ?? null,
    },
    ingredientsText: cleanIngredients,
    tracesText: cleanTraces,
    checkedAllergens: [...selectedAllergens],
    checkedDiets: [...selectedDiets],
    verdict,
    verdictLabel,
    disclaimer:
      "Deterministic screening based strictly on declared ingredient text. Never guarantees absence of cross-contamination; always verify physical packaging and consult a clinician for severe allergies.",
    allergenFindings,
    allDetectedAllergens,
    dietFindings,
    additiveFindings,
    recallNotices,
    metrics,
  };
}

/**
 * Compute SHA-256 hex digest using standard Web Crypto API (browser + Node 22).
 */
export async function computeSha256Hex(text) {
  const bytes = new TextEncoder().encode(String(text));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Canonical JSON serialization of passport payload (excluding its own hash) for tamper verification.
 */
export function canonicalPassportBody(record) {
  return JSON.stringify({
    passportId: record.passportId,
    createdAt: record.createdAt,
    holderLabel: record.holderLabel,
    productName: record.productName,
    barcode: record.barcode,
    source: record.source,
    verdict: record.verdict,
    verdictLabel: record.verdictLabel,
    checkedAllergens: record.checkedAllergens,
    checkedDiets: record.checkedDiets,
    conflictSummary: record.conflictSummary,
    note: record.note,
    previousHash: record.previousHash,
  });
}

/**
 * Seal a deterministic SHA-256 hash-chained Safety Passport receipt.
 */
export async function createPassportReceipt({
  analysis,
  holderLabel,
  note = "",
  previousHash = "GENESIS",
  passportNumber = 1,
  createdAt = new Date().toISOString(),
}) {
  const conflictItems = [
    ...analysis.allergenFindings.map((f) => `${f.label} (${f.severity})`),
    ...analysis.dietFindings
      .filter((f) => f.severity !== "clear")
      .map((f) => `${f.label} (${f.severity})`),
    ...analysis.recallNotices.map((r) => `Recall ${r.recallId}`),
  ];

  const record = {
    passportId: `OLP-${String(passportNumber).padStart(4, "0")}`,
    createdAt,
    holderLabel: normalizeText(holderLabel),
    productName: analysis.productName,
    barcode: analysis.barcode || "custom-label",
    source: analysis.source,
    verdict: analysis.verdict,
    verdictLabel: analysis.verdictLabel,
    checkedAllergens: [...analysis.checkedAllergens],
    checkedDiets: [...analysis.checkedDiets],
    conflictSummary: conflictItems.length ? conflictItems.join("; ") : "No conflicts matched",
    note: normalizeText(note),
    previousHash,
  };
  const sha256 = await computeSha256Hex(canonicalPassportBody(record));
  return { ...record, sha256 };
}

/**
 * Verify every receipt in a hash-chained Safety Passport ledger (detects 1-byte tampering).
 */
export async function verifyPassportChain(records) {
  const list = Array.isArray(records) ? records : [];
  let expectedPrev = "GENESIS";
  const details = [];
  let allValid = true;
  for (const rec of list) {
    const recomputed = await computeSha256Hex(canonicalPassportBody(rec));
    const linkOk = rec.previousHash === expectedPrev;
    const hashOk = recomputed === rec.sha256;
    const ok = linkOk && hashOk;
    if (!ok) allValid = false;
    details.push({
      passportId: rec.passportId,
      ok,
      hashOk,
      linkOk,
      expectedHash: recomputed,
      storedHash: rec.sha256,
    });
    expectedPrev = rec.sha256;
  }
  return { valid: allValid, count: list.length, details };
}
