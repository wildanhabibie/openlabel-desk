/**
 * <openlabel-badge> — Zero-dependency open-source Web Component for embedding
 * deterministic allergen, halal/dietary, and additive safety badges on any webpage.
 *
 * Usage:
 *   <script type="module" src="https://wildanhabibie.github.io/openlabel-desk/js/openlabel-badge.js"></script>
 *   <openlabel-badge barcode="3017620422003" allergens="tree_nuts,milk" diets="halal"></openlabel-badge>
 */

import { analyzeLabel, checkFoodRecalls, fetchOpenFoodFactsProduct, findCatalogProduct } from "./label-engine.js";

class OpenLabelBadge extends HTMLElement {
  static get observedAttributes() {
    return ["barcode", "ingredients", "product-name", "allergens", "diets", "live"];
  }

  constructor() {
    super();
    this.attachShadow({ mode: "open" });
  }

  connectedCallback() {
    void this.render();
  }

  attributeChangedCallback() {
    if (this.isConnected) {
      void this.render();
    }
  }

  async render() {
    const barcode = (this.getAttribute("barcode") || "").trim();
    const ingredientsAttr = (this.getAttribute("ingredients") || "").trim();
    const nameAttr = (this.getAttribute("product-name") || "").trim();
    const allergens = (this.getAttribute("allergens") || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const diets = (this.getAttribute("diets") || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const useLive = this.getAttribute("live") === "true";

    let product = barcode ? findCatalogProduct(barcode) : null;
    if (!product && barcode && useLive) {
      product = await fetchOpenFoodFactsProduct(barcode);
    }

    const base = product || {
      barcode,
      productName: nameAttr || (barcode ? `Barcode ${barcode}` : "Custom Label"),
      brand: "",
      ingredientsText: ingredientsAttr,
      tracesText: "",
      novaGroup: null,
      nutriScore: null,
      nutriments: {},
      source: ingredientsAttr ? "Embedded label attribute" : "Not found in offline catalog",
    };

    const recallData = await checkFoodRecalls({
      productName: base.productName,
      brand: base.brand,
      barcode: base.barcode,
      liveLookup: false,
    });

    const result = analyzeLabel({
      ...base,
      allergens,
      diets,
      recalls: recallData.notices,
    });

    const palette = {
      CONFLICT_DETECTED: { bg: "#FEF2F2", border: "#DC2626", text: "#991B1B", dot: "#DC2626" },
      CAUTION_TRACES: { bg: "#FFFBEB", border: "#D97706", text: "#92400E", dot: "#D97706" },
      NO_CONFLICT_FOUND: { bg: "#ECFDF5", border: "#059669", text: "#065F46", dot: "#059669" },
      INSUFFICIENT_DATA: { bg: "#F3F4F6", border: "#6B7280", text: "#374151", dot: "#6B7280" },
    }[result.verdict];

    const flags = [
      ...result.allergenFindings.map((f) => `${f.label}: ${f.severity}`),
      ...result.dietFindings.filter((f) => f.severity !== "clear").map((f) => `${f.label}: ${f.severity}`),
      ...result.recallNotices.map((r) => `Recall ${r.recallId}`),
    ];

    const root = this.shadowRoot;
    root.textContent = "";

    const style = document.createElement("style");
    style.textContent = `
      :host { display: inline-block; font-family: system-ui, -apple-system, sans-serif; }
      .badge {
        display: flex; flex-direction: column; gap: 6px;
        padding: 12px 14px; border-radius: 12px;
        background: ${palette.bg}; border: 1.5px solid ${palette.border}; color: ${palette.text};
        max-width: 380px; box-sizing: border-box;
      }
      .top { display: flex; align-items: center; gap: 8px; font-weight: 700; font-size: 13px; }
      .dot { width: 9px; height: 9px; border-radius: 50%; background: ${palette.dot}; flex-shrink: 0; }
      .title { font-size: 14px; font-weight: 600; color: #111827; }
      .meta { font-size: 12px; color: #374151; line-height: 1.4; }
      .foot { font-size: 11px; color: #4B5563; display: flex; justify-content: space-between; gap: 8px; }
    `;

    const card = document.createElement("div");
    card.className = "badge";
    card.setAttribute("role", "status");

    const top = document.createElement("div");
    top.className = "top";
    const dot = document.createElement("span");
    dot.className = "dot";
    const verdictEl = document.createElement("span");
    verdictEl.textContent = result.verdictLabel;
    top.append(dot, verdictEl);

    const title = document.createElement("div");
    title.className = "title";
    title.textContent = result.productName;

    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = flags.length
      ? flags.join(" · ")
      : "No matched allergen/diet conflicts in declared ingredients.";

    const foot = document.createElement("div");
    foot.className = "foot";
    const scores = document.createElement("span");
    scores.textContent = [
      result.nutriScore ? `Nutri-Score ${result.nutriScore}` : null,
      result.novaGroup ? `NOVA ${result.novaGroup}` : null,
    ]
      .filter(Boolean)
      .join(" · ") || "Deterministic check";
    const brandTag = document.createElement("span");
    brandTag.textContent = "OpenLabel Desk";
    foot.append(scores, brandTag);

    card.append(top, title, meta, foot);
    root.append(style, card);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("openlabel-badge")) {
  customElements.define("openlabel-badge", OpenLabelBadge);
}

export { OpenLabelBadge };
