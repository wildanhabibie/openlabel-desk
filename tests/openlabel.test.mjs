import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";

import { ActionRegistry } from "../runtime/actions.js";
import { AgentNetwork, validateNetwork } from "../runtime/kernel.js";
import { buildToolTable, runAgent } from "../runtime/runner.js";
import { TraceBus } from "../runtime/trace.js";
import { analyzeLabel, verifyPassportChain } from "../js/label-engine.js";
import { App } from "../script.js";
import { registerActions } from "../site-actions.js";
import { registerActions as registerBridgeActions } from "../bridge/bridge-actions.js";
import { AssistantMount } from "../site.js";
import { ScriptedModel } from "./scripted_model.mjs";

const NETWORK_NAME = "openlabel_desk";
const MANIFEST = JSON.parse(await readFile(new URL("../agent-manifest.json", import.meta.url), "utf8"));
const CONFIG = JSON.parse(await readFile(new URL(`../${NETWORK_NAME}.network.json`, import.meta.url), "utf8"));
const BASE = "http://127.0.0.1:8080";
const CALL_BUDGET = 16000;

function makeScope() {
  return { base: BASE, network: NETWORK_NAME };
}

async function buildRegistry() {
  const registry = new ActionRegistry();
  const scope = makeScope();
  await registerActions({
    register: registry.register.bind(registry, scope),
  });
  return { registry, scope };
}

describe("OpenLabel Desk — deterministic engine, actions, bridge, dialog & scripted agent", () => {
  it("passes runtime network validation and registers every agentTool as local-only within CALL_BUDGET", async () => {
    const network = new AgentNetwork(CONFIG, NETWORK_NAME);
    const validation = validateNetwork(network);
    assert.deepEqual(validation.errors, []);
    assert.deepEqual(validation.warnings, []);

    const { registry, scope } = await buildRegistry();
    const entries = registry.catalog(scope);
    const names = new Set(entries.map((e) => e.name));
    for (const toolName of MANIFEST.actions.agentTools) {
      assert.ok(names.has(toolName), `Expected ${toolName} to be registered`);
      const entry = entries.find((e) => e.name === toolName);
      assert.equal(entry.availability, "local-only");
    }

    // Verify irreversible tool is hidden when no confirmation callback is provided
    const ctxNoConfirm = {
      network,
      manifest: MANIFEST,
      actions: registry,
      baseOrigin: BASE,
      displayOrigin: new URL(BASE).host,
      trace: new TraceBus(),
      isTop: true,
      frontMan: network.findFrontMan(),
      history: [],
      llm: new ScriptedModel([]),
    };
    const sealerSpec = network.getAgentSpec("passport_sealer");
    const sealerTableNoConfirm = await buildToolTable(ctxNoConfirm, sealerSpec, [], null);
    assert.equal(sealerTableNoConfirm.toolByName.has("website_seal_safety_passport"), false);

    // Verify prompt + tool definition size stays within CALL_BUDGET
    const ctxWithConfirm = { ...ctxNoConfirm, confirmWebsiteActions: async () => false };
    const frontSpec = network.getAgentSpec(network.findFrontMan());
    const frontTable = await buildToolTable(ctxWithConfirm, frontSpec, [], null);
    const toolChars = JSON.stringify(frontTable.toolSchemas || []).length;
    const totalChars = (frontSpec.instructions || "").length + toolChars;
    assert.ok(totalChars <= CALL_BUDGET, `Prompt+tools ${totalChars} exceeded CALL_BUDGET ${CALL_BUDGET}`);
  });

  it("bridge shares only public read-only actions and exposes zero private profile data", async () => {
    const shared = [];
    registerBridgeActions({
      register(def) {
        shared.push(def);
      },
    });
    assert.deepEqual(
      shared.map((d) => d.name),
      ["get_desk_state", "inspect_product"],
    );
    for (const def of shared) {
      assert.equal(def.effect, "read");
      assert.equal(def.availability, "bridge");
      assert.deepEqual(def.callerOrigins, ["*"]);
    }
    const desk = await shared[0].execute({});
    assert.equal(desk.profile, undefined);
    assert.ok(Array.isArray(desk.catalog) && desk.catalog.length >= 10);

    const nutella = await shared[1].execute({
      barcode: "3017620422003",
      allergens: ["tree_nuts"],
      diets: ["vegan"],
    });
    assert.equal(nutella.ok, true);
    assert.equal(nutella.analysis.verdict, "CONFLICT_DETECTED");
    assert.ok(nutella.analysis.allergenFindings.some((f) => f.id === "tree_nuts" && f.severity === "conflict"));
  });

  it("detects allergens, halal pork gelatin, E-numbers, and recall notices deterministically", async () => {
    const haribo = await App.page.inspectProduct({
      barcode: "4901330573492",
      allergens: [],
      diets: ["halal", "vegan"],
      liveLookup: false,
    });
    assert.equal(haribo.ok, true);
    assert.equal(haribo.analysis.verdict, "CONFLICT_DETECTED");
    const halalFinding = haribo.analysis.dietFindings.find((d) => d.id === "halal");
    assert.equal(halalFinding.severity, "conflict");
    assert.ok(halalFinding.matchedTerms.some((t) => t.toLowerCase().includes("pork")));

    const recallSample = await App.page.inspectProduct({
      barcode: "8888077101018",
      allergens: ["peanuts", "milk"],
      diets: ["halal", "infant_caution"],
      liveLookup: false,
    });
    assert.equal(recallSample.ok, true);
    assert.equal(recallSample.analysis.verdict, "CONFLICT_DETECTED");
    assert.ok(recallSample.analysis.recallNotices.length >= 1);
    assert.ok(recallSample.analysis.additiveFindings.some((a) => a.code === "E120"));
  });

  it("refuses invalid allergen/diet IDs without mutating state", () => {
    const before = App.page.getState();
    const res = App.page.updateDietaryProfile({ allergens: ["unicorns"] });
    assert.equal(res.ok, false);
    assert.equal(res.field, "allergens");
    const after = App.page.getState();
    assert.equal(after.stateVersion, before.stateVersion);
    assert.deepEqual(after.profile, before.profile);
  });

  it("enforces stale expectedVersion refusal and seals + verifies SHA-256 chain with 1-byte tamper detection", async () => {
    await App.page.loadProductToDesk({ barcode: "089686010947", liveLookup: false });
    const state = App.page.getState();

    const staleDialog = AssistantMount.reviewDetails("seal_safety_passport", {
      holderLabel: "Family Pantry",
      expectedVersion: state.stateVersion - 1,
    });
    assert.ok(staleDialog.refusal && staleDialog.refusal.includes("state changed"));

    const validDialog = AssistantMount.reviewDetails("seal_safety_passport", {
      holderLabel: "  Family Pantry  ",
      note: "Checked noodles",
      expectedVersion: state.stateVersion,
    });
    assert.equal(validDialog.refusal, undefined);
    assert.equal(validDialog.Holder, "Family Pantry");
    assert.ok(validDialog.Product.includes("Indomie"));

    const sealed = await App.page.sealSafetyPassport({
      holderLabel: "  Family Pantry  ",
      note: "Checked noodles",
      expectedVersion: state.stateVersion,
    });
    assert.equal(sealed.ok, true);
    assert.equal(sealed.chainValid, true);
    assert.match(sealed.passport.sha256, /^[a-f0-9]{64}$/);

    const tampered = [{ ...sealed.passport, holderLabel: "Family PantrX" }];
    const checkTampered = await verifyPassportChain(tampered);
    assert.equal(checkTampered.valid, false);
    assert.equal(checkTampered.details[0].hashOk, false);
  });

  it("runs openlabel_concierge through runtime/runner.js with a scripted model", async () => {
    const network = new AgentNetwork(CONFIG, NETWORK_NAME);
    const { registry } = await buildRegistry();
    const model = new ScriptedModel([
      {
        tool: "website_get_desk_state",
        arguments: {},
      },
      {
        text: "Checked the current OpenLabel Desk state and verified catalog.",
      },
    ]);

    const ctx = {
      network,
      manifest: MANIFEST,
      actions: registry,
      baseOrigin: BASE,
      displayOrigin: new URL(BASE).host,
      trace: new TraceBus(),
      isTop: true,
      frontMan: network.findFrontMan(),
      history: [],
      llm: model,
      confirmWebsiteActions: async () => false,
    };

    const reply = await runAgent(ctx, network.findFrontMan(), "What products are available?");
    const replyText = typeof reply === "string" ? reply : reply?.text || JSON.stringify(reply);
    assert.ok(replyText.includes("OpenLabel Desk"), `Unexpected reply: ${replyText}`);
    assert.equal(model.calls.length, 2);
    const results = model.toolResults(1);
    assert.equal(results.length, 1);
    assert.equal(results[0].status, "succeeded");
    assert.ok(results[0].result.catalog.length >= 10);
  });

  it("keeps pure analyzeLabel deterministic for custom pasted ingredients", () => {
    const res = analyzeLabel({
      productName: "Oat Energy Bar",
      ingredientsText: "Oats, roasted almonds, honey, sea salt.",
      tracesText: "May contain sesame.",
      allergens: ["tree_nuts", "sesame"],
      diets: ["vegan", "infant_caution"],
    });
    assert.equal(res.verdict, "CONFLICT_DETECTED");
    assert.equal(res.metrics.trackedAllergenConflicts, 1);
    assert.equal(res.metrics.trackedAllergenTraces, 1);
    assert.equal(res.metrics.dietConflicts, 2);
  });
});
