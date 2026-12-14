import assert from "node:assert/strict";
import { test } from "node:test";
import { createModelRun, createOpenRouter } from "../src/models.js";
import { AgentStore } from "../src/store.js";
import { createUpstreams } from "../src/upstreams.js";
import { answerPrompt } from "../src/prompts.js";
import { createTurnService } from "../src/turn.js";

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
    assert.equal(headers["X-XME-Tenant-Proof"], undefined);
    return Response.json([]);
  });
  await createUpstreams({ ...config, crmUrl: "http://crm.test", saasUrl: "http://saas.test" })
    .clientTool({ customerId: "customer" }, "get_wallets", {});
});

test("runtime uses the SaaS tenant fallback prompt only when CRM has no tenant prompt", async (t) => {
  let crmPrompt = " ";
  let crmTone = "CONCISE";
  const runtime = {
    enabled: true, version: "p1", systemPrompt: "platform instructions", guardRules: "Only output ALLOW or BLOCK.",
    guardModel: "owner/guard", reasoningModel: "owner/primary", reasoningModels: ["owner/backup"],
    reasoningTemperature: 0.4, reasoningMaxTokens: 640, tenantPrompt: "SaaS fallback",
    limits: { perMinute: 3, perDay: 5 }, credit: { available: "0.001", periodId: "p" },
  };
  t.mock.method(globalThis, "fetch", async (url) => Response.json(
    url.hostname === "crm.test" ? { enabled: true, version: "c1", systemPrompt: crmPrompt, tone: crmTone } : runtime
  ));
  const adapters = createUpstreams({ crmUrl: "http://crm.test", saasUrl: "http://saas.test", saasTenantCode: "0001" });
  const first = await adapters.settings({ customerId: "customer" });
  assert.equal(first.periodId, "p");
  assert.equal(first.tenant.systemPrompt, "SaaS fallback");
  assert.match(answerPrompt(first), /platform instructions[\s\S]*SaaS fallback/);
  assert.match(answerPrompt(first), /先给结论，只补充必要说明/);
  assert.equal(first.platform.guardRules, runtime.guardRules);
  assert.equal(first.guardModel, runtime.guardModel);
  assert.equal(first.reasoningModel, runtime.reasoningModel);
  assert.equal(Object.hasOwn(first, "reasoningTemperature"), false);
  assert.equal(Object.hasOwn(first, "reasoningMaxTokens"), false);
  assert.equal(Object.hasOwn(first, "reasoningModels"), false);
  crmPrompt = "CRM instructions";
  crmTone = undefined;
  assert.doesNotMatch(answerPrompt(await adapters.settings({ customerId: "customer" })), /SaaS fallback/);
  assert.match(answerPrompt(await adapters.settings({ customerId: "customer" })), /专业、清晰/);
  delete runtime.tenantPrompt;
  assert.equal((await adapters.settings({ customerId: "customer" })).tenant.systemPrompt, "CRM instructions");
  runtime.guardRules = " ";
  await assert.rejects(adapters.settings({ customerId: "customer" }), { code: "saas_unavailable" });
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

test("guard receives only the SaaS system prompt and each newly submitted question", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(JSON.parse(options.body));
    const chunk = (delta, finish) => `data: ${JSON.stringify({
      id: "guard-result", model: "owner/guard", object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
    const verdict = calls.length === 1 ? "ALLOW" : "BLOCK";
    return new Response(chunk({ role: "assistant", content: verdict }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const guardRules = "只做安全判断。只返回 ALLOW 或 BLOCK。";
  const input = { clientMessageId: "new-turn", message: "这个账户现在有多少余额？", conversationId: "same-conversation" };
  const subject = { customerId: "customer" };
  const finished = new Map();
  const turns = createTurnService({
    router: createOpenRouter("https://models.test/api/v1", "test-key"),
    store: {
      existing: async (_, request) => finished.get(request.clientMessageId),
      begin: async (_, request) => ({ id: request.clientMessageId, question: request.message,
        conversationId: request.conversationId, status: "running" }),
      history: async () => ({ items: [] }),
      latestSelection: async () => ({ kind: "trading", id: "balance-account" }),
      newAttempt: async () => {}, recordGeneration: async () => {}, recordReceipt: async () => {},
      finish: async (turn, status, result) => { finished.set(turn.id, { ...turn, status, result }); return true; },
    },
    upstreams: {
      settings: async () => ({
        guardModel: "owner/guard", reasoningModel: "owner/answer", periodId: "period",
        platform: { version: "p1", guardRules, systemPrompt: "平台回答提示词" },
        tenant: { version: "c1", guardRules: "CRM 守卫规则", systemPrompt: "租户回答提示词", tone: "CONCISE" },
      }),
      clientTool: async (_, name, args) => {
        assert.equal(name, "get_trading_accounts");
        const account = { accountRef: "balance-account", account: "***2048" };
        return args.accountRef ? { ...account, currency: "USD", balance: "1250.00" } : [account];
      },
      authorizeDelivery: async () => {},
    },
  });
  const signal = new AbortController().signal;
  const first = await turns.run(subject, await turns.start(subject, input, signal), signal, () => {});
  assert.equal(first.status, "completed");
  assert.match(first.result.text, /USD 1250\.00/);
  assert.equal((await turns.start(subject, input, signal)).replay.status, "completed");
  const followUp = { ...input, clientMessageId: "follow-up", message: "怎么打开帮助中心？" };
  const second = await turns.run(subject, await turns.start(subject, followUp, signal), signal, () => {});
  assert.equal(second.status, "blocked");
  assert.equal((await turns.start(subject, followUp, signal)).replay.status, "blocked");
  await turns.history(subject, input.conversationId, signal);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(({ model, messages }) => [model, messages]), [
    ["owner/guard", [{ role: "system", content: guardRules }, { role: "user", content: input.message }]],
    ["owner/guard", [{ role: "system", content: guardRules }, { role: "user", content: followUp.message }]],
  ]);
});

test("SaaS receives the same tenant proof as CRM and no CRM service secret", async (t) => {
  const crmToken = "x".repeat(32);
  const api = createUpstreams({ crmUrl: "http://crm.test", saasUrl: "http://saas.test",
    saasTenantCode: "0017", saasToken: "service", crmToken });
  const paths = [];
  let credit = { available: "0.000000000000000001", periodId: "p" };
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    paths.push(url.pathname);
    if (url.hostname === "crm.test") return Response.json({ enabled: true, systemPrompt: "", version: "c" });
    assert.equal(url.pathname, "/internal/xme/tenants/0017/runtime");
    assert.equal(headers["X-XME-Tenant-Proof"], "cab50486f30ed75d82e74bf135aa3f0895fda69d2178bf5af77ba6298027a7ad");
    assert.equal(headers.Authorization, "Bearer service");
    assert(!JSON.stringify(headers).includes(crmToken));
    return Response.json({ enabled: true, version: "p1", guardModel: "owner/guard", reasoningModel: "owner/answer",
      systemPrompt: "", guardRules: "ALLOW/BLOCK", limits: { perMinute: 3, perDay: 5 }, credit });
  });
  const subject = { customerId: "customer" };
  assert.equal((await api.settings(subject)).periodId, "p");
  assert.deepEqual(paths.sort(), ["/internal/xme/access", "/internal/xme/tenants/0017/runtime"]);
  for (const available of ["0", "0.00", "-0.1"]) {
    credit = { available, periodId: "p" };
    await assert.rejects(api.settings(subject), { status: 409, code: "credit_exhausted" });
  }
  for (credit of [undefined, {}, { available: "1" }, { available: 1, periodId: "p" }]) {
    await assert.rejects(api.settings(subject), { status: 503, code: "saas_unavailable" });
  }
});
