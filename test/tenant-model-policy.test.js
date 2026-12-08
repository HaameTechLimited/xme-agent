import assert from "node:assert/strict";
import { test } from "node:test";
import { createModelRun } from "../src/models.js";
import { createUpstreams } from "../src/upstreams.js";
import { answerPrompt } from "../src/prompts.js";

test("runtime uses the SaaS tenant fallback prompt only when CRM has no tenant prompt", async (t) => {
  let crmPrompt = " ";
  const runtime = {
    enabled: true, version: "p1", systemPrompt: "platform instructions", guardRules: "",
    guardModel: "owner/guard", reasoningModels: ["owner/backup", "owner/primary"],
    reasoningTemperature: 0.4, reasoningMaxTokens: 640, tenantPrompt: "SaaS fallback",
    limits: { perMinute: 3, perDay: 5 },
  };
  t.mock.method(globalThis, "fetch", async (url) => Response.json(
    url.hostname === "crm.test" ? { enabled: true, version: "c1", systemPrompt: crmPrompt, guardRules: "" } : runtime
  ));
  const adapters = createUpstreams({ crmUrl: "http://crm.test", saasUrl: "http://saas.test", saasTenantCode: "0001" });
  const first = await adapters.settings({ customerId: "customer" });
  assert.equal(first.tenant.systemPrompt, "SaaS fallback");
  assert.match(answerPrompt(first), /platform instructions[\s\S]*SaaS fallback/);
  assert.deepEqual(first.reasoningModels, runtime.reasoningModels);
  assert.equal(first.reasoningTemperature, 0.4);
  assert.equal(first.reasoningMaxTokens, 640);
  crmPrompt = "CRM instructions";
  assert.doesNotMatch(answerPrompt(await adapters.settings({ customerId: "customer" })), /SaaS fallback/);
  delete runtime.tenantPrompt;
  delete runtime.reasoningTemperature;
  delete runtime.reasoningMaxTokens;
  const legacy = await adapters.settings({ customerId: "customer" });
  assert.equal(legacy.reasoningTemperature, 0.2);
  assert.equal(legacy.reasoningMaxTokens, 800);
});

test("failed primary model falls back in tenant order with the configured reasoning settings", async () => {
  const calls = [];
  const router = {
    model: (id) => ({ id, provider: "openrouter" }),
    send(model, context, options) {
      calls.push({ id: model.id, temperature: options.temperature, maxTokens: options.maxTokens });
      const primary = model.id === "p/alternative";
      const message = {
        role: "assistant", model: model.id, content: primary ? [] : [{ type: "text", text: "ready" }],
        stopReason: primary ? "error" : "stop", errorMessage: primary ? "503 unavailable" : undefined,
      };
      return { async *[Symbol.asyncIterator]() {}, result: async () => message };
    },
  };
  const run = createModelRun({
    turn: { id: "test-request" }, signal: new AbortController().signal, router,
    settings: { reasoningModels: ["p/alternative", "p/primary"], reasoningTemperature: 0.4, reasoningMaxTokens: 640 },
    store: { newAttempt: async () => {}, recordReceipt: async () => {} }, upstreams: { credit: async () => "period" },
  });
  const reply = await run.stream(run.firstModel, { messages: [] }, {}, "reasoning").result();
  assert.equal(reply.content[0].text, "ready");
  assert.deepEqual(calls, [
    { id: "p/alternative", temperature: 0.4, maxTokens: 640 },
    { id: "p/primary", temperature: 0.4, maxTokens: 640 },
  ]);
});
