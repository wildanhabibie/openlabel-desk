/**
 * Registers OpenLabel Desk's page operations with the Open Agentic Web runtime.
 * Only actions listed in agent-manifest.json -> actions.agentTools become website_* tools.
 */

import { App } from "./script.js";

class SiteActions {
  static registerActions(actions) {
    actions.register(SiteActions.getDeskStateAction());
    actions.register(SiteActions.inspectProductAction());
    actions.register(SiteActions.updateDietaryProfileAction());
    actions.register(SiteActions.loadProductToDeskAction());
    actions.register(SiteActions.sealSafetyPassportAction());
  }

  static getDeskStateAction() {
    return {
      name: "get_desk_state",
      description:
        "Read the current OpenLabel Desk state: today's date, stateVersion, active dietary profile (allergens and diets), active product and deterministic safety analysis, sealed passport count, verified product catalog barcodes, supported allergen/diet IDs, partner links, and unsupported features. Call before answering about the catalog, profile, or active product, and call again in each turn that needs the current stateVersion.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: () => App.page.getState(),
    };
  }

  static inspectProductAction() {
    return {
      name: "inspect_product",
      description:
        "Run a read-only deterministic allergen, halal/dietary, additive, and recall audit on a barcode, catalog product name, or pasted ingredient text without changing the visible page. Pass optional allergens or diets arrays to test custom rules, or omit them to use the visitor's active local profile. Always returns code-verified verdicts and verbatim matched terms.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          barcode: {
            type: "string",
            maxLength: 32,
            description: "Product barcode digits (e.g. 3017620422003) from the visitor or catalog.",
          },
          productName: {
            type: "string",
            maxLength: 120,
            description: "Product name to search in catalog or label a custom ingredient check.",
          },
          ingredientsText: {
            type: "string",
            maxLength: 4000,
            description: "Raw ingredient text pasted by the visitor.",
          },
          tracesText: {
            type: "string",
            maxLength: 1000,
            description: "Optional allergen/traces advisory line from the package.",
          },
          allergens: {
            type: "array",
            maxItems: 10,
            items: {
              type: "string",
              enum: App.page.allergenIds(),
            },
            description: "Optional allergen IDs to check instead of the active profile.",
          },
          diets: {
            type: "array",
            maxItems: 7,
            items: {
              type: "string",
              enum: App.page.dietIds(),
            },
            description: "Optional dietary rule IDs to check instead of the active profile.",
          },
        },
      },
      execute: (args) => App.page.inspectProduct({ ...args, liveLookup: true }),
    };
  }

  static updateDietaryProfileAction() {
    return {
      name: "update_dietary_profile",
      description:
        "Call only when the visitor asks to change their active allergens or dietary frameworks on the page. Replaces the selected allergen and/or diet arrays in browser-local state, re-evaluates the active product, and returns the updated stateVersion and verdict. Reversible on the page.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          allergens: {
            type: "array",
            maxItems: 10,
            items: {
              type: "string",
              enum: App.page.allergenIds(),
            },
            description: "Complete list of allergen IDs to track locally.",
          },
          diets: {
            type: "array",
            maxItems: 7,
            items: {
              type: "string",
              enum: App.page.dietIds(),
            },
            description: "Complete list of dietary rule IDs to enforce locally.",
          },
        },
      },
      execute: (args) => App.page.updateDietaryProfile(args),
    };
  }

  static loadProductToDeskAction() {
    return {
      name: "load_product_to_desk",
      description:
        "Call only when the visitor asks to load a barcode, catalog product, or custom ingredient text into the visible OpenLabel Desk workbench. Updates the visible report and returns the new stateVersion and deterministic analysis. Reversible on the page.",
      effect: "write",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          barcode: {
            type: "string",
            maxLength: 32,
            description: "Barcode digits from the visitor or catalog.",
          },
          productName: {
            type: "string",
            maxLength: 120,
            description: "Product name from the visitor or catalog.",
          },
          ingredientsText: {
            type: "string",
            maxLength: 4000,
            description: "Custom ingredient list pasted by the visitor.",
          },
          tracesText: {
            type: "string",
            maxLength: 1000,
            description: "Optional traces or allergen statement.",
          },
        },
      },
      execute: (args) => App.page.loadProductToDesk({ ...args, liveLookup: true }),
    };
  }

  static sealSafetyPassportAction() {
    return {
      name: "seal_safety_passport",
      description:
        "Permanently append a SHA-256 hash-chained Safety Passport receipt for the currently loaded product to the session ledger. First ask for holderLabel (a name or household label). In the same turn you call it, first call website_get_desk_state and wait for its result to pass the latest stateVersion in expectedVersion. The browser asks the visitor to confirm before sealing.",
      effect: "irreversible",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["holderLabel", "expectedVersion"],
        properties: {
          holderLabel: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "Name or household label provided by the visitor (e.g. 'Family Pantry').",
          },
          note: {
            type: "string",
            maxLength: 200,
            description: "Optional short note to record inside the sealed receipt.",
          },
          expectedVersion: {
            type: "integer",
            minimum: 1,
            description: "Latest stateVersion from website_get_desk_state or the most recent write in this turn.",
          },
        },
      },
      execute: (args) => App.page.sealSafetyPassport(args),
    };
  }
}

export const registerActions = SiteActions.registerActions;
