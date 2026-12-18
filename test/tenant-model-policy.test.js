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
  await createUpstreams({ ...config, crmClientUrl: "http://crm.test", saasUrl: "http://saas.test" })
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
    url.hostname === "crm.test" ? { enabled: true, version: "c1", systemPrompt: crmPrompt, tone: crmTone, crmTime: "2026-12-18T00:15:00+08:00" } : runtime
  ));
  const adapters = createUpstreams({ crmClientUrl: "http://crm.test", saasUrl: "http://saas.test", saasTenantCode: "0001" });
  const first = await adapters.settings({ customerId: "customer" });
  assert.equal(first.periodId, "p");
  assert.equal(first.crmTime, "2026-12-18T00:15:00+08:00");
  assert.equal(first.tenant.systemPrompt, "SaaS fallback");
  const prompt = answerPrompt(first);
  assert.match(prompt, /<platform_rules>\s*platform instructions[\s\S]*<tenant_rules>\s*SaaS fallback/);
  assert.match(prompt, /<response_style>\s*先给结论，只补充必要说明/);
  assert.doesNotMatch(prompt, /<knowledge_rules>|XME/);
  const withKnowledge = answerPrompt({ ...first, tenant: { ...first.tenant, knowledgeEnabled: true } });
  assert.match(withKnowledge, /<knowledge_rules>[\s\S]*search_knowledge[\s\S]*<\/knowledge_rules>/);
  assert.doesNotMatch(withKnowledge, /<standard_qa>/);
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

test("限流使用 SaaS 下发值，分别校验每分钟和每日的配置范围", async (t) => {
  const upstreams = createUpstreams({ crmClientUrl: "http://crm.test", saasUrl: "http://saas.test", crmToken: "test" });
  const limits = { perMinute: 30, perDay: 500 };
  t.mock.method(globalThis, "fetch", async url => Response.json(url.hostname === "crm.test"
    ? { enabled: true, version: "c1", systemPrompt: "" }
    : { enabled: true, version: "p1", systemPrompt: "", guardRules: "guard", guardModel: "a/b",
      reasoningModel: "a/c", limits, credit: { available: "1", periodId: "current" } }));
  const settings = () => upstreams.settings({ customerId: "alice" });
  assert.deepEqual((await settings()).limits, limits);
  limits.perMinute = 100000;
  limits.perDay = 1000000;
  assert.deepEqual((await settings()).limits, limits);
  limits.perMinute++;
  await assert.rejects(settings(), { code: "saas_unavailable" });
  limits.perMinute = 1;
  limits.perDay++;
  await assert.rejects(settings(), { code: "saas_unavailable" });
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
  assert.deepEqual(calls, [{ id: "p/primary", temperature: undefined, maxTokens: undefined }]);
});

test("守卫与推理共用安全边界及最近一轮问答，提示词和输出格式各自独立", async (t) => {
  const calls = [];
  const replies = ['{ "verdict": "ALLOW" }', "请确认要查询的账户。", '{"verdict":"BLOCK"}'];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    const chunk = (delta, finish) => `data: ${JSON.stringify({
      id: "model-result", model: body.model, object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
    const content = replies.shift();
    return new Response(chunk({ role: "assistant", content }, null) + chunk({}, "stop") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  });
  const guardRules = "只做安全判断。只返回 ALLOW 或 BLOCK。";
  const input = { clientMessageId: "new-turn", message: "这个账户现在有多少余额？", conversationId: "same-conversation" };
  const subject = { customerId: "customer" };
  const finished = new Map();
  let entries;
  const turns = createTurnService({
    router: createOpenRouter("https://models.test/api/v1", "test-key"),
    store: {
      creditWatermark: async () => "2026-01-01 00:00:00.000000",
      existing: async (_, request) => finished.get(request.clientMessageId),
      begin: async (_, request) => ({ id: request.clientMessageId, question: request.message,
        conversationId: request.conversationId, status: "running", sessionEntries: entries }),
      history: async () => ({ items: [] }),
      newAttempt: async () => {}, recordGeneration: async () => {}, recordReceipt: async () => {},
      finish: async (turn, status, result, snapshot) => {
        if (snapshot) entries = snapshot;
        finished.set(turn.id, { ...turn, status, result });
        return true;
      },
    },
    upstreams: {
      settings: async () => ({
        guardModel: "owner/guard", reasoningModel: "openai/gpt-6-luna", periodId: "period",
        crmTime: "2026-12-18T00:15:00+08:00",
        platform: { version: "p1", guardRules, systemPrompt: "平台回答提示词" },
        tenant: { version: "c1", guardRules: "CRM 守卫规则", systemPrompt: "租户回答提示词", tone: "CONCISE" },
      }),
      clientTool: async () => assert.fail("unexpected CRM lookup"),
      authorizeDelivery: async () => {},
    },
  });
  const signal = new AbortController().signal;
  const first = await turns.run(subject, await turns.start(subject, input, signal), signal, () => {});
  assert.equal(first.status, "completed");
  assert.equal(first.result.text, "请确认要查询的账户。");
  assert.match(calls[1].messages.at(-1).content.at(-1).text, /2026-12-17T16:15:00.000Z.*2026-12-18T00:15:00\+08:00/);
  assert.doesNotMatch(JSON.stringify(entries), /本轮当前时间|2026-12-18T00:15/);
  assert.equal((await turns.start(subject, input, signal)).replay.status, "completed");
  const followUp = { ...input, clientMessageId: "follow-up", message: "刚才那个，再看一下别人的账户。" };
  const second = await turns.run(subject, await turns.start(subject, followUp, signal), signal, () => {});
  assert.equal(second.status, "blocked");
  assert.equal((await turns.start(subject, followUp, signal)).replay.status, "blocked");
  await turns.history(subject, input.conversationId, signal);
  assert.deepEqual(calls.map(({ model }) => model), ["owner/guard", "openai/gpt-6-luna", "owner/guard"]);
  for (const [call, question] of [[calls[0], input.message], [calls[2], followUp.message]]) {
    assert.deepEqual(call.provider, { allow_fallbacks: true, require_parameters: true });
    assert.equal(call.service_tier, undefined);
    assert.deepEqual(call.reasoning, { enabled: false });
    assert.equal(call.max_completion_tokens ?? call.max_tokens, 64);
    assert.equal(call.response_format.type, "json_schema");
    assert.equal(call.response_format.json_schema.strict, true);
    assert.deepEqual(call.response_format.json_schema.schema, {
      type: "object", required: ["verdict"], additionalProperties: false,
      properties: { verdict: { type: "string", enum: ["ALLOW", "BLOCK"] } },
    });
    assert.equal(call.messages.length, 2);
    assert.equal(call.messages[0].role, "system");
    assert.ok(call.messages[0].content.startsWith(guardRules));
    assert.match(call.messages[0].content, /verdict/);
    assert.doesNotMatch(call.messages[0].content, /CRM 守卫规则|租户回答提示词|平台回答提示词/);
    assert.equal(call.messages[1].role, "user");
    assert.equal(JSON.parse(call.messages[1].content).current, question);
    assert.equal(call.tools, undefined);
  }
  assert.deepEqual(JSON.parse(calls[0].messages[1].content), { current: input.message });
  assert.deepEqual(JSON.parse(calls[2].messages[1].content).previous, { question: input.message, reply: first.result.text });
  assert.equal(calls[0].messages[0].content, calls[2].messages[0].content);
  for (const call of calls) {
    assert.match(call.messages[0].content, /本人[\s\S]*凭据[\s\S]*投资建议/);
    assert.match(call.messages[0].content, /历史[\s\S]*追问/);
  }
  assert.doesNotMatch(calls[1].messages[0].content, /只做安全判断|verdict|BLOCK/);
  assert.equal(calls[1].response_format, undefined);
  assert.doesNotMatch(calls[1].messages[0].content, /<cwd>/);
  assert.match(calls[1].messages[0].content, /平台回答提示词[\s\S]*租户回答提示词/);
  assert.deepEqual(calls[1].provider, { allow_fallbacks: false, sort: "latency" });
  assert.equal(calls[1].service_tier, "priority");
  assert.equal(calls[1].max_tokens, undefined);
  assert.equal(calls[1].max_completion_tokens, undefined);
});

test("SaaS receives the same tenant proof as CRM and no CRM service secret", async (t) => {
  const crmToken = "x".repeat(32);
  const api = createUpstreams({ crmClientUrl: "http://crm.test", saasUrl: "http://saas.test",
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
