import assert from "node:assert/strict";
import { test } from "node:test";
import { createModelRun } from "../src/models.js";
import { AgentStore } from "../src/store.js";
import { createUpstreams } from "../src/upstreams.js";
import { answerPrompt } from "../src/prompts.js";

test("internal calls use the credentials and string tenant code loaded from sys_config", async (t) => {
  const crmToken = "crm-client-token-for-testing-only-1234";
  const store = new AgentStore({ async execute(sql, keys) {
    assert.match(sql, /FROM sys_config/);
    assert.deepEqual(keys, ["sys.internal.xme.client.service-token", "pay.gateway.app.id"]);
    return [[{ name: keys[0], value: crmToken }, { name: keys[1], value: "0018" }]];
  } });
  const config = await store.internalConfig();
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    assert.equal(url.pathname, "/internal/mcp/tools/get_wallets");
    assert.equal(headers.Authorization, `Bearer ${crmToken}`);
    assert.equal(headers["X-Tenant-Code"], "0018");
    return Response.json([]);
  });
  await createUpstreams({ ...config, crmUrl: "http://crm.test", saasUrl: "http://saas.test" })
    .clientTool({ customerId: "customer" }, "get_wallets", {});
});

test("runtime uses the SaaS tenant fallback prompt only when CRM has no tenant prompt", async (t) => {
  let crmPrompt = " ";
  const runtime = {
    enabled: true, version: "p1", systemPrompt: "platform instructions", guardRules: "",
    guardModel: "owner/guard", reasoningModel: "owner/primary", reasoningModels: ["owner/backup"],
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
  assert.equal(first.guardModel, runtime.guardModel);
  assert.equal(first.reasoningModel, runtime.reasoningModel);
  assert.equal(Object.hasOwn(first, "reasoningTemperature"), false);
  assert.equal(Object.hasOwn(first, "reasoningMaxTokens"), false);
  assert.equal(Object.hasOwn(first, "reasoningModels"), false);
  crmPrompt = "CRM instructions";
  assert.doesNotMatch(answerPrompt(await adapters.settings({ customerId: "customer" })), /SaaS fallback/);
  delete runtime.tenantPrompt;
  assert.equal((await adapters.settings({ customerId: "customer" })).tenant.systemPrompt, "CRM instructions");
});

test("a failed reasoning request does not switch models or send tenant tuning", async () => {
  const calls = [];
  const router = {
    model: (id) => ({ id, provider: "openrouter" }),
    send(model, context, options) {
      calls.push({ id: model.id, temperature: options.temperature, maxTokens: options.maxTokens });
      const message = {
        role: "assistant", model: model.id, content: [], stopReason: "error", errorMessage: "503 unavailable",
      };
      return { async *[Symbol.asyncIterator]() {}, result: async () => message };
    },
  };
  const run = createModelRun({
    turn: { id: "test-request" }, subject: { customerId: "customer" }, periodId: "period",
    signal: new AbortController().signal, router,
    settings: { guardModel: "p/guard", reasoningModel: "p/primary", reasoningModels: ["p/alternative", "p/primary"],
      reasoningTemperature: 0.4, reasoningMaxTokens: 640 },
    store: { newAttempt: async () => {}, recordReceipt: async () => {} }, upstreams: {},
  });
  const reply = await run.stream({ messages: [] }, {}, "reasoning").result();
  assert.equal(reply.stopReason, "error");
  assert.deepEqual(calls, [{ id: "p/primary", temperature: undefined, maxTokens: 800 }]);
});
