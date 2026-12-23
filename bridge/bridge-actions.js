/**
 * Public read-only actions shared by OpenLabel Desk with any peer Open Agentic Website
 * via its hidden cross-origin action bridge.
 *
 * Privacy guarantee: returns ONLY public catalog metadata, dietary rules, and
 * deterministic analysis of caller-supplied barcodes/ingredients. Never accesses
 * the visitor's browser-local dietary profile, private notes, or passport ledger.
 */

import { ALLERGEN_RULES, DIET_RULES, SITE_INFO } from "../js/catalog.js";
import {
  analyzeLabel,
  checkFoodRecalls,
  fetchOpenFoodFactsProduct,
  findCatalogProduct,
  listCatalogSummary,
} from "../js/label-engine.js";

const VALID_ALLERGEN_IDS = new Set(ALLERGEN_RULES.map((a) => a.id));
const VALID_DIET_IDS = new Set(DIET_RULES.map((d) => d.id));

class BridgeActions {
  static EVERY_SITE = ["*"];

  static registerActions(actions) {
    actions.register(BridgeActions.getDeskStateAction());
    actions.register(BridgeActions.inspectProductAction());
  }

  static getDeskStateAction() {
    return {
      name: "get_desk_state",
      description:
        "Read OpenLabel Desk's public product catalog barcodes, supported allergen and dietary screening rule IDs, partner links, and site capabilities. Changes nothing and returns no visitor private data.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: () => ({
        siteName: SITE_INFO.name,
        tagline: SITE_INFO.tagline,
        availableAllergens: ALLERGEN_RULES.map((a) => ({ id: a.id, label: a.label })),
        availableDiets: DIET_RULES.map((d) => ({ id: d.id, label: d.label, description: d.description })),
        catalog: listCatalogSummary(),
        partnerSites: SITE_INFO.partnerSites,
        unsupportedFeatures: SITE_INFO.unsupportedFeatures,
      }),
    };
  }

  static inspectProductAction() {
    return {
      name: "inspect_product",
      description:
        "Run a public read-only deterministic allergen, halal/dietary, additive, and recall audit on a barcode, catalog product name, or ingredient text for a calling agentic website. Pass allergens and/or diets arrays explicitly.",
      effect: "read",
      availability: "bridge",
      callerOrigins: BridgeActions.EVERY_SITE,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          barcode: {
            type: "string",
            maxLength: 32,
            description: "Barcode digits to inspect.",
          },
          productName: {
            type: "string",
            maxLength: 120,
            description: "Product name to search or label.",
          },
          ingredientsText: {
            type: "string",
            maxLength: 4000,
            description: "Raw ingredient text to audit.",
          },
          tracesText: {
            type: "string",
            maxLength: 1000,
            description: "Optional traces/allergen declaration.",
          },
          allergens: {
            type: "array",
            maxItems: 10,
            items: {
              type: "string",
              enum: ALLERGEN_RULES.map((a) => a.id),
            },
            description: "Allergen IDs to screen against.",
          },
          diets: {
            type: "array",
            maxItems: 7,
            items: {
              type: "string",
              enum: DIET_RULES.map((d) => d.id),
            },
            description: "Dietary rule IDs to screen against.",
          },
        },
      },
      execute: async ({
        barcode = "",
        productName = "",
        ingredientsText = "",
        tracesText = "",
        allergens = [],
        diets = [],
      } = {}) => {
        const cleanBarcode = String(barcode || "").trim();
        const cleanName = String(productName || "").trim();
        const cleanIngredients = String(ingredientsText || "").trim();
        const cleanTraces = String(tracesText || "").trim();

        if (!cleanBarcode && !cleanIngredients && !cleanName) {
          return {
            ok: false,
            reason: "Provide a barcode, catalog productName, or ingredientsText.",
          };
        }
        const safeAllergens = Array.isArray(allergens) ? allergens.filter((id) => VALID_ALLERGEN_IDS.has(id)) : [];
        const safeDiets = Array.isArray(diets) ? diets.filter((id) => VALID_DIET_IDS.has(id)) : [];

        let product = null;
        if (!cleanIngredients) {
          product = findCatalogProduct(cleanBarcode || cleanName);
          if (!product && cleanBarcode) {
            product = await fetchOpenFoodFactsProduct(cleanBarcode);
          }
          if (!product) {
            return {
              ok: false,
              reason: `Product "${cleanBarcode || cleanName}" not found in catalog or Open Food Facts.`,
            };
          }
        } else {
          product = {
            barcode: cleanBarcode,
            productName: cleanName || "Peer-Submitted Label",
            brand: "",
            ingredientsText: cleanIngredients,
            tracesText: cleanTraces,
            novaGroup: null,
            nutriScore: null,
            nutriments: {},
            source: "Peer-submitted ingredient text",
          };
        }

        const recallData = await checkFoodRecalls({
          productName: product.productName,
          brand: product.brand,
          barcode: product.barcode,
          liveLookup: false,
        });

        const analysis = analyzeLabel({
          ...product,
          allergens: safeAllergens,
          diets: safeDiets,
          recalls: recallData.notices,
        });

        return { ok: true, analysis };
      },
    };
  }
}

export const registerActions = BridgeActions.registerActions;
