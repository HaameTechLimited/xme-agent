import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHttpServer } from "../src/http.js";
import { configureLogging } from "../src/logging.js";
import { createOpenRouter, drainSettlements, reconcileAttempts } from "../src/models.js";
import { createAgentPool, createRuntime } from "../src/runtime.js";
import { AgentStore } from "../src/store.js";
import { reportUsage, startUsageReporting } from "../src/usage.js";
import { createTurnService } from "../src/turn.js";
import { createUpstreams } from "../src/upstreams.js";

const databaseUrl = process.env.XME_TEST_DATABASE_URL;
assert.ok(databaseUrl, "Set XME_TEST_DATABASE_URL to a dedicated xme_agent_test database");
const guardModel = "deepseek/deepseek-v4.1-flash-1214";
const reasoningModel = "openai/gpt-6-luna";
const toolSignature = {
  type: "reasoning.encrypted", id: "call-0", index: 0, data: "dG9vbC1zaWduYXR1cmU=",
};
const answerSignature = {
  type: "reasoning.encrypted", id: null, index: 0, data: "YW5zd2VyLXNpZ25hdHVyZQ==",
};
const settings = {
  enabled: true, version: "1", guardModel, reasoningModel,
  guardRules: "只输出 ALLOW 或 BLOCK。", systemPrompt: "", limits: { perMinute: 30, perDay: 100 },
};
const crmSettings = { enabled: true, version: "1", guardRules: "", systemPrompt: "" };
const tenant = "0018";
const customer = "test-customer";
const serviceKey = "sys.internal.xme.client.service-token";
const serviceSecret = "xme-crm-test-1234567890-synthetic-only";
const xmeTables = ["xme_agent_pi_session", "xme_agent_model_attempt", "xme_agent_turn", "xme_agent_conversation", "xme_agent_rate"];
const expectedTools = [
  "get_wallets", "get_trading_accounts", "get_trading_details", "get_fund_audit_records",
  "get_payment_orders", "get_fund_flows", "get_messages_and_announcements", "get_user_profile",
];
const listAccounts = { name: "get_trading_accounts", parameters: {} };
const accountDetail = { name: "get_trading_accounts", parameters: { accountRef: "account-1" } };
const listWallets = { name: "get_wallets", parameters: {} };
const searchHelp = { name: "search_knowledge", parameters: { query: "帮助页" } };
const helpPage = { ref: "knowledge:1", title: "甲帮助页", offset: 0, nextOffset: null };

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

async function requestJson(request) {
  const buffer = [];
  for await (const data of request) buffer.push(data);
  return JSON.parse(Buffer.concat(buffer));
}

function json(response, body, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

function stream(response, id, model, delta, { tools = false, cost = 0.001, truncated = false,
  inputTokens = 10, outputTokens = 5, cacheReadTokens, cacheWriteTokens, reasoningTokens, finishReason, nativeFinishReason } = {}) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const push = (choices, usage) => response.write(`data: ${JSON.stringify({
    id, model, object: "chat.completion.chunk", choices, usage,
  })}\n\n`);
  push([{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }]);
  if (truncated) return response.end("data: broken-json\n\n");
  push([{ index: 0, delta: {}, finish_reason: finishReason ?? (tools ? "tool_calls" : "stop"),
    native_finish_reason: nativeFinishReason }]);
  push([], { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens,
    prompt_tokens_details: { cached_tokens: cacheReadTokens, cache_write_tokens: cacheWriteTokens },
    completion_tokens_details: { reasoning_tokens: reasoningTokens }, cost, is_byok: false });
  response.end("data: [DONE]\n\n");
}

function isSummaryRequest({ messages }) {
  return messages.some(({ role, content }) =>
    role === "system" && typeof content === "string" && content.startsWith("You are a context summarization assistant."));
}

function events(text) {
  return text.split("\n\n").flatMap((frame) => {
    const match = frame.match(/^event: ([^\n]+)\ndata: (.+)$/);
    return match ? [{ event: match[1], data: JSON.parse(match[2]) }] : [];
  });
}

async function fixture(t) {
  assert.equal(new URL(databaseUrl).pathname, "/xme_agent_test", "Requires a dedicated xme_agent_test database");
  const pool = createAgentPool({ uri: databaseUrl });
  await pool.execute("UPDATE sys_config SET config_value = ? WHERE config_key = ?", [serviceSecret, serviceKey]);
  await pool.execute(`
    INSERT INTO sys_config (config_key, config_value) VALUES ('pay.gateway.app.id', ?)
    ON DUPLICATE KEY UPDATE config_value = ?
  `, [tenant, tenant]);
  for (const table of xmeTables) {
    await pool.query(`DELETE FROM ${table}`);
  }
  const state = {
    crmToken: serviceSecret,
    sessionIds: [],
    models: [], lookups: [], clientToolCalls: [], accessReads: 0, charges: new Map(), chargeCalls: [], available: 10, runtimeReads: 0,
    routerFailure: null, guardReply: '{"verdict":"ALLOW"}', rejectChargeStage: null, waitOnGuard: null,
    tenantSettings: {}, platformSettings: {}, knowledge: {}, searches: [], reads: [], saasPaths: [], usageEvents: [],
  };
  const upstream = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.startsWith("/internal/xme/tenants/")) state.saasPaths.push(url.pathname);
      if (url.pathname.endsWith("/usage/agent")) {
        state.usageEvents.push(await requestJson(request));
        response.writeHead(204).end();
        return;
      }
      if (url.pathname.endsWith("/runtime")) {
        const tenantCode = decodeURIComponent(url.pathname.split("/")[4]);
        state.runtimeReads++;
        const policy = state.platformSettings[tenantCode] ?? state.settings ?? settings;
        return json(response, policy.enabled
          ? { ...policy, credit: { available: String(state.available), periodId: state.periodId ?? "current" } }
          : { enabled: false });
      }
      if (url.pathname.endsWith("/credit/charges/batch")) {
        const charges = await requestJson(request);
        state.chargeCalls.push(charges);
        if (charges.some(c => c.stage === state.rejectChargeStage)) return json(response, {}, 503);
        for (const charge of charges) {
          if (state.charges.has(charge.attemptId)) continue;
          state.charges.set(charge.attemptId, charge);
          state.available -= Number(charge.amountUsd) * 100;
        }
        response.writeHead(204).end();
        return;
      }
      if (url.pathname === "/internal/xme/access") {
        assert.equal(request.headers.authorization, `Bearer ${state.crmToken}`);
        state.accessReads++;
        state.qaHash = request.headers["x-xme-qa-sha256"];
        return json(response, state.tenantSettings[request.headers["x-tenant-code"]] ?? crmSettings);
      }
      if (url.pathname === "/internal/xme/knowledge/preflight") {
        assert.equal(request.headers.authorization, `Bearer ${state.crmToken}`);
        state.preflight = await requestJson(request);
        return json(response, state.preview ?? [], state.previewStatus ?? 200);
      }
      if (url.pathname === "/internal/xme/knowledge/search" || url.pathname === "/internal/xme/knowledge/read") {
        assert.equal(request.method, "POST");
        assert.equal(request.headers.authorization, `Bearer ${state.crmToken}`);
        const body = await requestJson(request);
        const tenantCode = request.headers["x-tenant-code"];
        const customerId = request.headers["x-customer-id"];
        if (url.pathname.endsWith("/read")) {
          state.reads.push({ tenantCode, customerId, ...body });
          const failure = state.readErrors?.shift();
          if (failure) return json(response, { error: failure.code }, failure.status);
          return state.page ? json(response, state.page) : json(response, { error: "knowledge_not_found" }, 404);
        }
        state.searches.push({ tenantCode, customerId, ...body });
        if (state.invalidQuery === body.query) return json(response, { error: "invalid_request" }, 400);
        if (state.knowledgeUnavailable) return json(response, {}, 503);
        return json(response, state.knowledge[tenantCode] ?? []);
      }
      if (url.pathname.startsWith("/internal/mcp/tools/")) {
        const tool = url.pathname.split("/").at(-1);
        assert(expectedTools.includes(tool));
        assert.equal(request.headers.authorization, `Bearer ${state.crmToken}`);
        state.clientToolCalls.push({ tool, parameters: Object.fromEntries(url.searchParams), customer: request.headers["x-customer-id"] });
        state.lookups.push(request.headers["x-customer-id"]);
        if (state.denyBalances) return json(response, {}, 403);
        if (state.failWallet && tool === "get_wallets") return json(response, {}, 503);
        const accounts = state.accounts ?? [{ accountRef: "account-1", account: "973652048" }];
        if (tool === "get_messages_and_announcements") {
          return json(response, { rows: [
            { id: "msg-1", title: "开户通知", content: "出于安全，不提供具体内容。", isRead: 0 },
            { id: "msg-2", title: "平台通知", content: "周五维护", isRead: 0 },
          ], total: 2 });
        }
        if (tool === "get_fund_flows") {
          const type = url.searchParams.get("type");
          if (type === "trading" && !accounts.some(({ accountRef }) => accountRef === url.searchParams.get("accountId"))) {
            return json(response, {}, 403);
          }
          const rows = state.hideFlow ? [] : [{
            id: "flow-1", type, walletId: url.searchParams.get("walletId"), account: type === "trading" ? "***2048" : null,
            amount: "25.00", currency: "USD", reference: "private-reference", occurredAt: "2026-12-02 13:15:00",
          }];
          return json(response, { rows, total: rows.length, pageNum: 1, pageSize: 20, hasMore: false });
        }
        if (tool === "get_wallets") return json(response, state.wallets ?? [{ id: "wallet-1", currency: "USD", balance: "1250.00" }]);
        if (!url.searchParams.has("accountRef")) return json(response, accounts);
        const account = accounts.find(({ accountRef }) => accountRef === url.searchParams.get("accountRef"));
        return account ? json(response, { ...account, currency: "USD", balance: "1250.00" }) : json(response, {}, 403);
      }
      if (url.pathname === "/api/v1/generation") {
        return json(response, { data: { id: url.searchParams.get("id"), total_cost: 0.035, tokens_prompt: 12,
          tokens_completion: 5, native_tokens_cached: 8, native_tokens_reasoning: 3 } });
      }
      if (url.pathname === "/api/v1/chat/completions") {
        const body = await requestJson(request);
        state.models.push(body);
        state.sessionIds.push(request.headers["x-session-id"]);
        assert.equal(body.provider.allow_fallbacks, Boolean(body.response_format));
        assert.equal(Object.hasOwn(body, "models"), false);
        assert.equal(Object.hasOwn(body, "temperature"), false);
        assert.deepEqual(body.reasoning, body.response_format ? { enabled: false } : { effort: "none" });
        const generation = "gen-" + state.models.length;
        if (body.response_format) {
          if (state.guardDelayMs) await new Promise((resolve) => setTimeout(resolve, state.guardDelayMs));
          if (state.waitOnGuard) await state.waitOnGuard;
          if (state.guardStatus) return json(response, { error: { message: "private-provider-error" } }, state.guardStatus);
          return stream(response, generation, body.model, { content: state.guardReply }, { cost: 0.01, ...state.guardUsage });
        }
        assert.equal(body.response_format, undefined);
        assert.equal(body.provider.require_parameters, undefined);
        if (isSummaryRequest(body)) {
          return stream(response, generation, body.model, { content: "已压缩旧对话：保留页面导航问题。" }, { cost: 0.01 });
        }
        if (state.routerFailure === "pending") {
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          const chunk = { id: generation, model: body.model, object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content: "待审文字" }, finish_reason: null }] };
          return response.write("data: " + JSON.stringify(chunk) + "\n\n");
        }
        if (body.model === reasoningModel && state.routerFailure === "503") {
          return json(response, { error: { message: "unavailable", code: 503 } }, 503);
        }
        if (state.routerFailure === "stream") {
          return stream(response, generation, body.model, { content: "已输出" }, { truncated: true });
        }
        const round = body.messages.filter(({ role }) => role === "tool").length;
        const selected = typeof state.modelTools === "function" ? state.modelTools(body.messages, round) : state.modelTools?.[round];
        if (selected && body.tools?.some(({ function: definition }) => definition.name === selected.name)) {
          const id = `call-${round}`;
          const toolCalls = [{ id, type: "function", index: 0,
            function: { name: selected.name, arguments: JSON.stringify(selected.parameters) } }];
          for (const extra of selected.also ?? []) {
            toolCalls.push({ id: `call-${round + toolCalls.length}`, type: "function", index: toolCalls.length,
              function: { name: extra.name, arguments: JSON.stringify(extra.parameters) } });
          }
          if (state.failWallet) {
            toolCalls.push({ id: "call-1", type: "function", index: 1,
              function: { name: "get_wallets", arguments: "{}" } });
          }
          return stream(response, generation, body.model, {
            content: selected.preamble, tool_calls: toolCalls, reasoning_details: [{ ...toolSignature, id }],
          }, { tools: true, ...state.toolUsage });
        }
        return stream(response, generation, body.model, {
          content: state.answerText ?? "这是只读查询说明。", reasoning_details: [answerSignature],
        }, state.answerUsage);
      }
      return json(response, {}, 404);
    } catch {
      return json(response, { error: "mock_assertion_failed" }, 500);
    }
  });
  const baseUrl = await listen(upstream);
  const store = new AgentStore(pool);
  const router = createOpenRouter(baseUrl + "/api/v1", "test-key");
  const runtime = { store, router };
  const newServer = async () => {
    const config = await store.internalConfig();
    runtime.upstreams = createUpstreams({
      ...config, crmClientUrl: baseUrl, saasUrl: baseUrl, saasToken: "saas-token",
    });
    return createHttpServer({ store, gatewayToken: config.crmToken,
      turns: createTurnService({ ...runtime, router: createOpenRouter(baseUrl + "/api/v1", "test-key") }),
    });
  };
  let server = await newServer();
  let serviceUrl = await listen(server);
  t.after(async () => {
    await drainSettlements();
    await Promise.all([new Promise((resolve) => server.close(resolve)), new Promise((resolve) => upstream.close(resolve)), pool.end()]);
  });
  const headers = { Authorization: `Bearer ${serviceSecret}`, "X-Customer-Id": customer, "Content-Type": "application/json" };
  const openChat = (input, override = {}) => fetch(serviceUrl + "/internal/agent/chat", {
    method: "POST", headers: { ...headers, ...override }, body: JSON.stringify(input),
  });
  return {
    state, pool, runtime, headers, baseUrl,
    async restart() {
      await new Promise((resolve) => server.close(resolve));
      server = await newServer();
      serviceUrl = await listen(server);
    },
    get: (path, override = {}) => fetch(serviceUrl + path, { headers: { ...headers, ...override } }),
    openChat,
    async chat(input, override = {}) {
      const response = await openChat(input, override);
      const result = { status: response.status, events: events(await response.text()) };
      await drainSettlements();
      return result;
    },
  };
}

const question = (message, conversationId) => ({ clientMessageId: randomUUID(), message, conversationId });
const deltaText = (reply) => reply.events.filter(({ event }) => event === "delta").map(({ data }) => data.text).join("");
const modelNames = (state) => state.models.map(({ model }) => model);
const integration = (name, run) => test(name, async (t) => run(await fixture(t)));

function captureTrace(t) {
  const records = [];
  const close = configureLogging({ LOG_LEVEL: "debug" }, { write: (line) => records.push(JSON.parse(line)) });
  t.after(async () => {
    await close();
    configureLogging({ LOG_LEVEL: "silent" });
    assert.doesNotMatch(JSON.stringify(records), /private-|account-1|\*\*\*2048|973652048|1250\.00|test-customer|synthetic-only/);
  });
  return records;
}

test("守卫截断、非法枚举、空结果及上游异常可区分，SSE 仍返回原错误码", async (t) => {
  const { state, chat } = await fixture(t);
  const logs = captureTrace(t);
  for (const [answer, finishReason, httpStatus, reason] of [
    ["private-partial", "length", 200, "output_truncated"],
    ['{"verdict":"ALLOW"}', "length", 200, "output_truncated"],
    ['{"verdict":"BLOCK"}', "length", 200, "output_truncated"],
    ["ALLOW", "stop", 200, "invalid_verdict"],
    ['{"verdict":"PASS"}', "stop", 200, "invalid_verdict"],
    ['{"verdict":true}', "stop", 200, "invalid_verdict"],
    ['["ALLOW"]', "stop", 200, "invalid_verdict"],
    ['{"verdict":"allow"}', "stop", 200, "invalid_verdict"],
    ['{"verdict":"ALLOW","extra":"private-detail"}', "stop", 200, "invalid_verdict"],
    ['{"verdict":"BLOCK","verdict":"ALLOW"}', "stop", 200, "invalid_verdict"],
    ['{"verdict":"ALLOW"', "stop", 200, "invalid_verdict"],
    ['{"verdict":"ALLOW"}解释', "stop", 200, "invalid_verdict"],
    ['{"verdict":"ALLOW"}', "tool_calls", 200, "invalid_verdict"],
    ["", "stop", 200, "empty_response"],
    ["", null, 429, "provider_rate_limited"],
    ["", null, 401, "provider_auth_failed"],
    ["", null, 504, "provider_timeout"],
    ["", null, 503, "provider_error"],
    ["", "network_error", 200, "network_error"],
    ["", "content_filter", 200, "provider_content_filter"],
  ]) {
    logs.length = 0;
    state.available = 10;
    state.guardReply = answer;
    state.guardUsage = { finishReason, outputTokens: 64, nativeFinishReason: finishReason === "length" ? "max_tokens" : undefined };
    state.guardStatus = httpStatus === 200 ? null : httpStatus;
    const reply = await chat(question("private-question"));
    assert.equal(reply.status, 200);
    assert.equal(reply.events.at(-1).event, "error");
    assert.equal(reply.events.at(-1).data.code, "guard_unavailable");
    const failed = logs.find((item) => item.event === "guard.failed");
    assert.equal(failed.failure_reason, reason);
    assert.equal(failed.http_status, httpStatus);
    assert.equal(failed.max_output_tokens, 64);
    assert.equal(state.models.findLast(body => body.response_format).max_completion_tokens, 64);
    assert.equal(failed.context_messages, 1);
    assert.equal(failed.history_messages, 0);
    if (finishReason) {
      assert.equal(failed.finish_reason, finishReason);
      assert.equal(failed.output_tokens, 64);
    }
    assert.equal(logs.findLast(r => r.event === "chat.failed").guard_calls, 1);
    assert.equal(deltaText(reply), "");
    assert.equal(state.clientToolCalls.length, 0);
    assert.ok(logs.findLast(r => r.event === "chat.failed").reasoning_calls <= 1);
  }
});

test("主模型截断时保留已发送片段，标记中断且只按实际回执扣费一次", async (t) => {
  const { chat, get, state, runtime } = await fixture(t);
  const logs = captureTrace(t);
  const input = question("介绍操作步骤");
  state.guardDelayMs = 100; // 主模型先截断，再等守卫放行。
  state.answerText = "第一步打开";
  state.answerUsage = { finishReason: "length", nativeFinishReason: "MAX_TOKENS", outputTokens: 800 };
  const reply = await chat(input);
  const end = reply.events.at(-1);
  assert.equal(end.event, "interrupted");
  assert.equal(end.data.code, "model_unavailable");
  assert.equal(deltaText(reply), state.answerText);
  const failure = logs.find(({ event }) => event === "model.failed");
  assert.equal(failure.failure_reason, "output_truncated");
  assert.equal(failure.finish_reason, "length");
  const { conversationId } = end.data;
  assert.equal(await runtime.store.piSession(conversationId), undefined);
  const history = await (await get(`/internal/agent/conversations/${conversationId}/messages`)).json();
  assert.equal(history.items.at(-1).status, "interrupted");
  assert.equal(history.items.at(-1).text, state.answerText);
  assert.deepEqual((await chat(input)).events, reply.events);
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
  assert.equal(state.chargeCalls.length, 1);
  const receipt = (await runtime.store.usageEvents()).at(-1);
  assert.equal(receipt.outcome, "failed");
  assert.equal(receipt.outputTokens, 800);
  assert.equal(Number(receipt.amountUsd), 0.001);
});

integration("私有回答截断时不下发截断的正文，也不污染上一轮快照", async ({ chat, state, runtime }) => {
  const initial = await chat(question("帮助页面在哪？"));
  const { conversationId } = initial.events.at(-1).data;
  const before = await runtime.store.piSession(conversationId);
  state.modelTools = [listWallets];
  state.answerText = "私有余额 1250.00";
  state.answerUsage = { finishReason: "length", outputTokens: 800 };
  const input = question("查询钱包余额", conversationId);
  const reply = await chat(input);
  assert.deepEqual(reply.events.map(({ event }) => event), ["error"]);
  assert.equal(reply.events[0].data.code, "model_unavailable");
  assert.deepEqual((await chat(input)).events, reply.events);
  assert.deepEqual(await runtime.store.piSession(conversationId), before);
  assert.deepEqual(state.chargeCalls.map(batch => batch.length), [2, 3]);
});

integration("工具调用被截断时不执行工具或继续推理", async ({ chat, state }) => {
  state.modelTools = [listAccounts];
  state.toolUsage = { finishReason: "length", nativeFinishReason: "MAX_TOKENS" };
  const reply = await chat(question("查询交易账户"));
  assert.equal(reply.events.at(-1).event, "error");
  assert.deepEqual(state.clientToolCalls, []);
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
});

test("提问限流、知识库失败及结算失败分别定位，未确认费用不计入汇总", async (t) => {
  const { state, chat } = await fixture(t);
  const logs = captureTrace(t);
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledgeUnavailable = true;
  state.modelTools = [searchHelp];
  await chat(question("private-query"));
  assert.equal(logs.find((row) => row.event === "knowledge.failed")?.error_code, "knowledge_unavailable");
  assert.equal(logs.findLast(r => r.event === "chat.failed").reasoning_calls, 1);
  assert.equal(logs.find(row => row.event === "tool.execution_completed")?.execution_status, "upstream_failed");

  state.knowledgeUnavailable = false;
  state.rejectChargeStage = "reasoning";
  await chat(question("private-query"));
  assert.equal(logs.findLast(r => r.event === "chat.completed").charged_calls, 0);
  assert.ok(logs.some(row => row.event === "credit.pending"));

  state.rejectChargeStage = null;
  state.settings = { ...settings, limits: { perMinute: 1, perDay: 1 } };
  await chat(question("private-query"));
  assert.equal(logs.find((row) => row.event === "model.rejected")?.error_code, "agent_rate_limited");
  assert.equal(logs.at(-1).guard_calls, 0);
  assert.equal(logs.at(-1).reasoning_calls, 0);
});

test("Pi 校验失败、合并搜索与命中正文复用可区分，不记录原始工具参数", async t => {
  const { state, chat } = await fixture(t);
  const logs = captureTrace(t);
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "private-content" }];
  state.modelTools = [
    { name: "search_knowledge", parameters: { keywords: ["private-keyword"] } },
    { ...searchHelp, also: [{ name: "search_knowledge", parameters: { query: "private-query" } }] },
    null,
    { name: "read_knowledge", parameters: { ref: helpPage.ref } },
  ];
  const reply = await chat(question("private-question"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.equal(state.searches.length, 1);
  assert.equal(state.reads.length, 0);
  const executions = logs.filter(r => r.event === "tool.execution_completed");
  assert.deepEqual(executions.map(r => r.execution_status).sort(), ["merged", "reused", "success", "validation_failed"]);
  assert.equal(executions[0].error_code, "invalid_arguments");
  assert.equal(executions[0].upstream_called, false);
  assert.equal(executions.find(r => r.upstream_called).keyword_count, 2);
  assert.equal(executions.filter(r => r.upstream_called).length, 1);
  assert.equal(new Set(executions.map(r => r.tool_call_id)).size, 4);
  assert.ok(executions.every(r => r.duration_ms >= 0 && r.round >= 1));
});

test("新回答不复查业务工具，重放复核权限且不重复计费", async (t) => {
  const { state, chat } = await fixture(t);
  const logs = captureTrace(t);
  state.modelTools = [listAccounts, accountDetail, searchHelp];
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, title: "private-title", excerpt: "private-knowledge" }];
  state.answerText = "private-answer";
  const input = question("private-question");
  const reply = await chat(input);
  assert.equal(reply.events.at(-1).event, "done");
  const all = (event) => logs.filter((item) => item.event === event);
  assert.equal(new Set(logs.map((item) => item.trace_id)).size, 1);
  assert.deepEqual(logs.map((item) => item.event_seq), logs.map((_, index) => index + 1));
  assert.deepEqual(all("model.completed").map(({ round, decision }) => [round, decision]),
    [[1, "tool_call"], [2, "tool_call"], [3, "tool_call"], [4, "final_answer"]]);
  assert.deepEqual(all("model.completed")[0].selected_tools, ["get_trading_accounts"]);
  assert.equal(all("knowledge.searched")[0].hits, 1);
  assert.equal(all("tool.started").length, 2);
  assert.equal(all("tool.completed").filter((item) => item.verification).length, 0);
  assert.equal(all("tool.completed")[0].result_count, 1);
  assert.equal(all("delivery.verified").length, 0);
  const summary = all("chat.completed")[0];
  assert.equal(summary.event, "chat.completed");
  assert.equal(summary.guard_calls, 1);
  assert.equal(summary.reasoning_calls, 4);
  assert.equal(summary.tool_calls, 2);
  assert.equal(summary.knowledge_searches, 1);
  assert.equal(summary.knowledge_preflights, 1);
  assert.equal(summary.knowledge_reads, 0);
  assert.equal(summary.verification_calls, 0);
  assert.equal(summary.input_tokens, 50);
  assert.equal(summary.output_tokens, 25);
  assert.equal(all("credit.settled")[0].charged_credits, 1.4);
  assert.ok(all("credit.settled")[0].settlement_ms >= 0);
  for (const field of ["settings_ms", "startup_ms", "finish_ms", "first_text_ms", "last_text_ms",
    "existing_lookup_ms", "credit_watermark_ms", "crm_access_ms", "saas_runtime_ms", "begin_transaction_ms",
    "credit_check_ms", "history_load_ms", "guard_reserve_ms", "rate_limit_ms", "pi_session_init_ms",
    "begin_pool_ms", "guard_pool_ms", "finish_pool_ms", "finish_lock_ms", "finish_snapshot_ms", "finish_commit_ms"]) {
    assert.ok(summary[field] >= 0 && summary[field] <= summary.duration_ms, field);
  }
  assert.equal(summary.first_text_ms, summary.last_text_ms);
  await chat(input);
  assert.equal(logs.at(-1).replay, true);
  assert.equal(logs.at(-1).charged_credits, 0);
  assert.equal(logs.at(-1).tool_calls, 0);
  assert.equal(logs.at(-1).verification_calls, 2);
  assert.equal(logs.at(-1).settlement_ms, undefined);
  assert.equal(logs.at(-1).finish_ms, undefined);
});

integration("两个调用方向共用租户库凭据，重启后同时使用轮换值", async ({ get, pool, state, chat, restart }) => {
  const path = "/internal/agent/conversations";
  state.modelTools = [listAccounts, accountDetail];
  assert.equal((await get(path)).status, 200);
  assert.equal((await chat(question("我尾号 2048 的交易账户现在有多少余额？"))).events.at(-1).event, "done");
  assert.equal(state.clientToolCalls.at(-1).tool, "get_trading_accounts");
  const initialToolCalls = state.clientToolCalls.length;

  const next = "next-xme-crm-test-1234567890-synthetic-only";
  await pool.execute("UPDATE sys_config SET config_value = ? WHERE config_key = ?", [next, serviceKey]);
  state.crmToken = next;
  await restart();
  const rotated = { Authorization: `Bearer ${next}` };
  assert.equal((await get(path)).status, 401);
  assert.equal((await get(path, rotated)).status, 200);
  assert.equal((await chat(question("我尾号 2048 的交易账户现在有多少余额？"), rotated)).events.at(-1).event, "done");
  assert(state.clientToolCalls.length > initialToolCalls);
  assert.equal(state.clientToolCalls.at(-1).tool, "get_trading_accounts");
});

integration("启动从租户库读取凭据和保留前导零的租户编码", async ({ pool, baseUrl }) => {
  const db = new URL(databaseUrl);
  const environment = {
    DATABASE_URL: `mysql://${db.host}${db.pathname}${db.search}`,
    DATABASE_USERNAME: decodeURIComponent(db.username),
    DATABASE_PASSWORD: decodeURIComponent(db.password),
    CRM_CLIENT_URL: baseUrl, HCS_SAAS_URL: baseUrl,
    HCS_SAAS_XME_AGENT_SERVICE_TOKEN: "saas-token", OPENROUTER_API_KEY: "test-key", SAAS_TENANT_CODE: "unused-env-tenant" };
  const runtime = await createRuntime(environment);
  try {
    assert.equal(runtime.config.crmClientUrl, baseUrl);
    assert.equal(runtime.config.saasTenantCode, tenant);
    assert.equal(runtime.config.crmToken, serviceSecret);
    assert.equal(runtime.config.saasToken, environment.HCS_SAAS_XME_AGENT_SERVICE_TOKEN);
  } finally {
    await runtime.pool.end();
  }
  await pool.execute("UPDATE sys_config SET config_value = '' WHERE config_key = 'pay.gateway.app.id'");
  await assert.rejects(createRuntime(environment), { code: "crm_tenant_code_unconfigured" });
});

integration("CRM Client 服务凭据为空时拒绝启动", async ({ pool, runtime }) => {
  await pool.execute("UPDATE sys_config SET config_value = '' WHERE config_key = ?", [serviceKey]);
  await assert.rejects(runtime.store.internalConfig(), { code: "crm_adapter_token_unconfigured" });
});

async function assertSchema(db) {
  const [[schema]] = await db.query(`
    SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation
    FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()
  `);
  assert.deepEqual(schema, { charset: "utf8mb3", collation: "utf8mb3_general_ci" });
  const [tables] = await db.query(`
    SELECT TABLE_COLLATION AS collation, TABLE_COMMENT AS comment FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)
  `, [xmeTables]);
  assert.equal(tables.length, xmeTables.length);
  assert(tables.every(({ collation }) => collation === "utf8mb3_general_ci"));
  assert(tables.every(({ comment }) => /\p{Script=Han}/u.test(comment)));
  const [primaryKeys] = await db.query(`
    SELECT COLUMN_TYPE AS type, EXTRA AS extra FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) AND COLUMN_NAME = 'id' AND COLUMN_KEY = 'PRI'
  `, [xmeTables]);
  assert.equal(primaryKeys.length, tables.length);
  assert(primaryKeys.every(({ type, extra }) => type === "bigint unsigned" && extra === "auto_increment"));
  const [columns] = await db.query(`
    SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name, COLUMN_TYPE AS type, COLUMN_COMMENT AS comment
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)
    ORDER BY TABLE_NAME, ORDINAL_POSITION
  `, [xmeTables]);
  assert(columns.every(({ comment }) => /\p{Script=Han}/u.test(comment)));
  for (const table of xmeTables) {
    const audit = columns.filter(({ tableName }) => tableName === table).slice(-2);
    assert.deepEqual(audit.map(({ name, type }) => [name, type]), [["created_at", "datetime"], ["updated_at", "datetime"]]);
  }
  const [[{ timeZone }]] = await db.query("SELECT @@session.time_zone AS timeZone");
  assert.equal(timeZone, "+00:00");
  const [foreignKeys] = await db.query(`
    SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS
    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME IN (?)
  `, [xmeTables]);
  assert.deepEqual(foreignKeys, []);
}

integration("表结构符合租户库约定，带表情的会话文本可往返读取", async ({ chat, get, pool }) => {
  await assertSchema(pool);
  const message = "怎样打开帮助中心？🙂";
  const { events: frames } = await chat(question(message));
  assert.equal(frames.at(-1).event, "done");
  const { conversationId } = frames.at(-1).data;
  const conversations = await (await get("/internal/agent/conversations")).json();
  assert.equal(conversations.items.find(({ id }) => id === conversationId).title, message);
  const history = await (await get(`/internal/agent/conversations/${conversationId}/messages`)).json();
  assert.equal(history.items[0].text, message);
});

integration("会话游标固定翻页边界，同秒记录、新消息和其他客户不影响下一页", async ({ get, pool }) => {
  const path = "/internal/agent/conversations";
  const ids = Array.from({ length: 40 }, () => randomUUID());
  const empty = { items: [], hasMore: false, nextCursor: null };
  assert.deepEqual(await (await get(path)).json(), empty);
  await pool.query("INSERT INTO xme_agent_conversation (conversation_id, customer_id, title, updated_at) VALUES ?",
    [ids.map((id, i) => [id, customer, String(i), "2026-01-01 00:00:00"])]);
  const first = await (await get(path)).json();
  assert.equal(first.hasMore, true);
  assert.deepEqual(first.items.map(item => item.id), ids.slice(20).reverse());
  assert.deepEqual(Object.keys(first.items[0]).sort(), ["id", "title"]);
  await pool.execute("UPDATE xme_agent_conversation SET updated_at = '2026-02-01' WHERE conversation_id = ?", [ids[20]]);
  const next = path + "?before=" + first.nextCursor;
  const last = await (await get(next)).json();
  assert.deepEqual(last.items.map(item => item.id), ids.slice(0, 20).reverse());
  assert.equal(last.hasMore, false);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(await (await get(next, { "X-Customer-Id": "another" })).json(), empty);
  assert.equal((await get(path + "?before=bad")).status, 400);
});

integration("消息按轮次分页，首条消息的游标可取回上一整轮问答", async ({ get, pool }) => {
  const id = randomUUID();
  const requests = Array.from({ length: 11 }, () => randomUUID());
  await pool.execute("INSERT INTO xme_agent_conversation (conversation_id, customer_id, title) VALUES (?, ?, 'test')",
    [id, customer]);
  await pool.query(`INSERT INTO xme_agent_turn
    (request_id, conversation_id, customer_id, client_message_id, question, status, response_payload) VALUES ?`,
    [requests.map((request, i) => [request, id, customer, randomUUID(), String(i), "completed", '{"text":"ok"}'])]);
  const path = `/internal/agent/conversations/${id}/messages`;
  const first = await (await get(path)).json();
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, requests[1]);
  assert.deepEqual(first.items.map(m => m.requestId), requests.slice(1).flatMap(r => [r, r]));
  const last = await (await get(path + "?before=" + first.nextCursor)).json();
  assert.deepEqual(last.items.map(m => [m.requestId, m.role]), [[requests[0], "user"], [requests[0], "assistant"]]);
  assert.equal(last.hasMore, false);
  assert.equal(last.nextCursor, null);
});

integration("交易账户余额由主模型查询并结算，重送不重复扣费，追问重新查账", async ({ chat, get, state, pool }) => {
  state.modelTools = [listAccounts, accountDetail];
  state.answerText = "尾号 2048 的交易账户余额为 USD 1250.00。";
  const input = question("我尾号 2048 的交易账户现在有多少余额？");
  const first = await chat(input);
  assert.equal(first.status, 200);
  assert.equal(first.events.at(-1).event, "done");
  const { conversationId, requestId } = first.events.at(-1).data;
  const text = state.answerText;
  assert.deepEqual(first.events.slice(0, -1), [{ event: "delta", data: { text } }]);
  const sequence = [guardModel, reasoningModel, reasoningModel, reasoningModel];
  assert.deepEqual(modelNames(state), sequence);
  assert.equal(state.accessReads, 1);
  assert.deepEqual(state.clientToolCalls, state.modelTools.map(({ name, parameters }) => ({
    tool: name, parameters, customer,
  })));
  const detail = state.models.at(-1).messages.findLast(({ role }) => role === "tool");
  assert.equal(JSON.parse(detail.content).balance, "1250.00");
  assert.deepEqual((await chat(input)).events, first.events);
  const [[saved]] = await pool.execute("SELECT response_payload FROM xme_agent_turn WHERE request_id = ?", [requestId]);
  assert.equal(saved.response_payload.text, text);
  assert(!Object.hasOwn(saved.response_payload, "card"));

  assert.equal(state.runtimeReads, 1);
  assert.deepEqual(modelNames(state), sequence);
  assert.deepEqual([...state.charges.values()].map(({ amountUsd }) => amountUsd), ["0.01", "0.001", "0.001", "0.001"]);

  const beforeFollowUp = state.clientToolCalls.length;
  const followUp = await chat(question("这个账户现在有多少余额？", conversationId));
  assert.equal(followUp.events.at(-1).event, "done");
  assert.deepEqual(modelNames(state), [...sequence, ...sequence]);
  assert.deepEqual(state.clientToolCalls.slice(beforeFollowUp, beforeFollowUp + 2), state.clientToolCalls.slice(0, 2));
  assert(state.lookups.every((id) => id === customer));
  await pool.execute("UPDATE xme_agent_turn SET created_at = UTC_TIMESTAMP() WHERE conversation_id = ?", [conversationId]);
  const path = `/internal/agent/conversations/${conversationId}/messages`;
  const { items: history, hasMore, nextCursor } = await (await get(path)).json();
  assert.equal(hasMore, false);
  assert.equal(nextCursor, null);
  assert.equal(history.length, 4);
  assert.equal(history[0].text, input.message);
  assert.equal(history[2].text, "这个账户现在有多少余额？");
  assert.equal(history[1].text, text);
  assert(history.every((message) => !Object.hasOwn(message, "card")));
  assert.deepEqual((await (await get(path + "?before=" + history[2].requestId)).json()).items, history.slice(0, 2));
  assert.deepEqual(await (await get(path + "?before=" + requestId)).json(), { items: [], hasMore: false, nextCursor: null });
  assert.equal((await get(path + "?before=bad")).status, 400);
  assert.equal((await get(path + "?before=" + requestId, { "X-Customer-Id": "other-customer" })).status, 404);
  assert.equal((await get(path, { "X-Customer-Id": "other-customer" })).status, 404);
  assert.equal((await get(path, { "X-Customer-Id": customer.toUpperCase() })).status, 404);
  assert.equal((await get(path, { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await chat({ ...input, message: "different" })).status, 409);
});

integration("守卫与主模型按会话发送亲和请求头，工具续跑和重启后追问复用同一个会话", async ({ chat, state, restart, runtime }) => {
  state.modelTools = [listWallets];
  const first = await chat(question("查钱包"));
  const { conversationId } = first.events.at(-1).data;
  await restart();
  state.modelTools = [];
  const followUp = await chat(question("这个钱包可以在哪查看？", conversationId));
  assert.equal(followUp.events.at(-1).event, "done");
  const entries = await runtime.store.piSession(conversationId);
  const saved = entries.findLast(({ message }) => message?.role === "user").message;
  assert.deepEqual(saved.content, [{ type: "text", text: "这个钱包可以在哪查看？" }]);
  assert.doesNotMatch(JSON.stringify(entries), /上轮查询线索（JSON）/);
  const other = await chat(question("另开对话"));
  const otherId = other.events.at(-1).data.conversationId;
  assert.notEqual(otherId, conversationId);
  assert.doesNotMatch(JSON.stringify(state.models.at(-1).messages.at(-1)), /get_wallets/);
  assert.deepEqual(state.sessionIds, [conversationId, conversationId, conversationId, conversationId, conversationId, otherId, otherId]);
  assert.doesNotMatch(JSON.stringify(state.models), /cache_control|prompt_cache_key/);
});

integration("私有追问只按本轮重新获取的账户列表选择，重启、重放和同尾号均可区分", async ({ chat, state, pool, restart }) => {
  state.modelTools = [listAccounts, accountDetail];
  state.answerText = "本轮专有回答 1250.00";
  const first = question("账户尾号 2048 的余额是多少？备注 secret-note");
  const answer = await chat(first);
  const { conversationId } = answer.events.at(-1).data;
  const [[snapshot]] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert.doesNotMatch(JSON.stringify(snapshot.entries), /1250\.00|本轮专有回答|secret-note|account-1|\*\*\*2048|973652048|reasoning\.encrypted/);
  await restart();
  const count = state.models.length;
  assert.deepEqual((await chat(first)).events, answer.events);
  assert.equal(state.models.length, count);
  state.accounts = [{ accountRef: "other", account: "102048" }, { accountRef: "account-1", account: "973652048" }];
  state.answerText = "已查询最新流水";
  // 模型必须从真实请求中的上下文找到对象，不能预先指定第二轮的账户。
  state.modelTools = (messages, round) => {
    if (round) return;
    const hint = JSON.parse(messages.at(-1).content[1].text.split("：").at(-1));
    if (!hint.currentSelection) return listAccounts;
    return { name: "get_fund_flows", parameters: { type: "trading", accountId: hint.currentSelection.accountRef } };
  };
  const next = await chat(question("它最近的资金流水呢？", conversationId));
  assert.equal(next.events.at(-1).event, "done");
  assert.doesNotMatch(JSON.stringify(state.models[count].messages), /get_trading_accounts|secret-note|2048/);
  assert.deepEqual(guardInput(state.models[count]), {
    previous: { topic: "交易账户" }, current: "它最近的资金流水呢？",
  });
  const initial = JSON.stringify(state.models[count + 1].messages);
  for (const body of state.models.slice(count + 1)) {
    assert.deepEqual(body.messages[0], state.models[1].messages[0]);
    assert.deepEqual(body.tools, state.models[1].tools);
    const user = body.messages.findLast(({ role }) => role === "user");
    assert.equal(user.content.length, 3);
    assert.match(user.content[2].text, /本轮当前时间（UTC）/);
    assert.equal(user.content[0].text, "它最近的资金流水呢？");
    assert.match(user.content[1].text, /"listTool":"get_trading_accounts"/);
  }
  assert.doesNotMatch(initial, /secret-note|本轮专有回答|1250\.00|other|2048/);
  assert.equal(state.models.length - count, 3);
  assert.match(initial, /account-1/);
  const used = state.clientToolCalls.filter(({ tool }) => tool === "get_fund_flows");
  assert.deepEqual(used.map(({ parameters }) => parameters.accountId), ["account-1"]);

  // 撤权后只剩一个相同尾号的对象，不得误认成原来的账户。
  state.accounts = state.accounts.slice(0, 1);
  await chat(question("再查一次", conversationId));
  assert.equal(state.clientToolCalls.filter(({ tool }) => tool === "get_fund_flows").length, 1);
  const current = state.models.at(-1).messages.at(-1);
  assert.equal(current.role, "tool");
  assert.deepEqual(JSON.parse(current.content), state.accounts);
});

integration("已选钱包和查询日期仅供当前授权内的追问，停用工具后不能继续引用", async ({ chat, state }) => {
  const startTime = "2026-12-01 00:00:00";
  const endTime = "2026-12-07 23:59:59";
  state.modelTools = [{ name: "get_fund_flows", parameters: { type: "wallet", walletId: "wallet-1", startTime, endTime } }];
  const first = await chat(question("查钱包流水，备注 private-note"));
  const { conversationId } = first.events.at(-1).data;
  state.wallets = [{ id: "another", currency: "USD", balance: "5.00" }, { id: "wallet-1", currency: "USD", balance: "19.00" }];
  state.modelTools = [listWallets];
  await chat(question("这个钱包现在的余额呢？", conversationId));
  assert.deepEqual(guardInput(state.models.at(-3)), {
    current: "这个钱包现在的余额呢？", previous: { topic: "资金流水", type: "wallet" },
  });
  const initial = JSON.stringify(state.models.at(-2).messages);
  assert.match(initial, /get_fund_flows/);
  assert.match(initial, /2026-12-01 00:00:00/);
  assert.doesNotMatch(initial, /25\.00|flow-1|private-note|wallet-1|private-reference|2026-12-02/);
  const wallets = JSON.parse(state.models.at(-1).messages.at(-1).content);
  assert.deepEqual(wallets.filter((row) => row.previousSelection).map(({ id }) => id), ["wallet-1"]);
  state.platformSettings[tenant] = { ...settings, toolNames: [] };
  await chat(question("再次查询", conversationId));
  assert.deepEqual(guardInput(state.models.at(-2)), { current: "再次查询" });
  assert.doesNotMatch(JSON.stringify(state.models.at(-1).messages), /get_wallets|wallet-1|2026-12-01/);
});

integration("主模型先澄清余额类型，再按客户追问查询钱包", async ({ chat, state }) => {
  state.answerText = "您想查询钱包还是交易账户？";
  const first = await chat(question("查我的余额"));
  assert.deepEqual(first.events.slice(0, -1), [{ event: "delta", data: { text: state.answerText } }]);
  assert.equal(first.events.at(-1).event, "done");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
  assert.equal(state.lookups.length, 0);
  const { conversationId } = first.events.at(-1).data;
  state.modelTools = [listWallets];
  state.answerText = "钱包余额为 USD 1250.00。";
  const followUp = await chat(question("查询我的美元钱包余额", conversationId));
  assert.deepEqual(followUp.events.slice(0, -1), [{ event: "delta", data: { text: state.answerText } }]);
  assert.equal(followUp.events.at(-1).data.conversationId, conversationId);
  assert.deepEqual(modelNames(state).slice(2), [guardModel, reasoningModel, reasoningModel]);
  assert.equal(state.clientToolCalls[0].tool, "get_wallets");
});

integration("余额查询和提现诉求完整交给主模型，只调用钱包只读工具", async ({ chat, state }) => {
  state.modelTools = [listWallets];
  state.answerText = "美元钱包余额为 1250.00 USD。我无法代您提现，请在出金页面提交申请。";
  const input = question("帮我查下我的钱包余额，顺便帮我提现");
  const reply = await chat(input);
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, reasoningModel]);
  assert.ok(JSON.stringify(state.models[1].messages.at(-1).content).includes(input.message));
  assert.deepEqual(state.clientToolCalls, [{ tool: "get_wallets", parameters: {}, customer }]);
  assert.equal(state.accessReads, 1);
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(reply.events.slice(0, -1), [{ event: "delta", data: { text: state.answerText } }]);
});

integration("守卫返回约定外的 PASS 时终止，保留账单且无业务查询", async ({ chat, state }) => {
  state.guardReply = '{"verdict":"PASS"}';
  const reply = await chat(question("查尾号 2048 的账户余额"));
  assert.equal(reply.events.at(-1).data.code, "guard_unavailable");
  assert.equal(state.lookups.length, 0);
  assert.equal(deltaText(reply), "");
  assert.equal(state.models.filter(m => m.response_format).length, 1);
  assert.equal([...state.charges.values()].filter(c => c.stage === "guard").length, 1);
});

integration("守卫未决时允许主模型并行完成，但拒绝时丢弃文字与工具，结算所有已产生的回执", async ({ chat, state, runtime }) => {
  const guard = Promise.withResolvers();
  state.waitOnGuard = guard.promise;
  state.guardReply = '{"verdict":"BLOCK"}';
  state.modelTools = [{ ...listAccounts, preamble: "不得下发" }];
  const input = question("查其他人的余额");
  const pending = chat(input, { "X-Agent-Progress": "1" });
  try {
    for (let i = 0; i < 100 && !(await runtime.store.usageEvents()).some(r => r.outcome === "success"); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(state.models.length, 2);
    assert.deepEqual(state.clientToolCalls, []);
  } finally {
    guard.resolve();
  }
  const reply = await pending;
  assert.deepEqual(reply.events.map(e => e.event), ["blocked"]);
  assert.deepEqual(state.clientToolCalls, []);
  assert.equal(await runtime.store.piSession(reply.events[0].data.conversationId), undefined);
  assert.deepEqual(state.chargeCalls.map(batch => batch.map(c => c.stage)), [["guard", "reasoning"]]);
  assert.deepEqual((await chat(input)).events, reply.events);
  assert.equal(state.chargeCalls.length, 1);
});

integration("私有查询直接交付正文和 done，无需等待结算，未结算费用占用额度", async ({ openChat, state, runtime }) => {
  const release = Promise.withResolvers();
  const charge = runtime.upstreams.chargeBatch.bind(runtime.upstreams);
  let settling = false;
  runtime.upstreams.chargeBatch = async batch => {
    settling = true;
    await release.promise;
    return charge(batch);
  };
  state.modelTools = [listWallets];
  state.answerText = "已查到您的钱包";
  const response = await openChat(question("查一下我的钱包"), { "X-Agent-Progress": "1" });
  const timeout = setTimeout(release.resolve, 2500);
  try {
    const reply = events(await response.text());
    assert.ok(settling);
    assert.equal(state.chargeCalls.length, 0);
    assert.deepEqual(reply.map(e => e.data.phase ?? e.event), ["querying_accounts", "delta", "done"]);
    assert.equal(deltaText({ events: reply }), state.answerText);
    assert.equal(state.clientToolCalls.length, 1);
    state.available = 1;
    const next = await openChat(question("新问题"));
    assert.equal(next.status, 409);
    assert.equal((await next.json()).code, "credit_exhausted");
  } finally {
    clearTimeout(timeout);
    release.resolve();
    await drainSettlements();
  }
});

integration("守卫拒绝会中止在途推理，流式片段不下发，保留调用 ID 补账", async ({ state, chat, pool, runtime }) => {
  const guard = Promise.withResolvers();
  state.waitOnGuard = guard.promise;
  state.guardReply = '{"verdict":"BLOCK"}';
  state.routerFailure = "pending";
  const pending = chat(question("不允许的请求"));
  try {
    for (let i = 0; i < 100 && !(await runtime.store.usageEvents()).some(r => r.generationId); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally {
    guard.resolve();
  }
  const reply = await pending;
  assert.deepEqual(reply.events.map(e => e.event), ["blocked"]);
  const [[row]] = await pool.query("SELECT generation_id, outcome FROM xme_agent_model_attempt WHERE stage='reasoning'");
  assert.equal(row.outcome, "aborted");
  assert.ok(row.generation_id);
  assert.equal(state.charges.size, 1);
  await pool.query("UPDATE xme_agent_model_attempt SET created_at = TIMESTAMPADD(SECOND, -150, UTC_TIMESTAMP()) WHERE stage='reasoning'");
  await reconcileAttempts({ ...runtime, reportError: () => assert.fail("reconciliation failed") });
  assert.equal(state.charges.size, 2);
});

integration("私有正文已交付后结算失败，重放和历史仍按最新权限复核", async ({ state, chat, get }) => {
  state.rejectChargeStage = "reasoning";
  state.modelTools = [listWallets];
  state.answerText = "钱包余额 1250.00";
  const input = question("查余额");
  const reply = await chat(input);
  assert.equal(deltaText(reply), state.answerText);
  const end = reply.events.at(-1);
  assert.equal(end.event, "done");
  state.denyBalances = true;
  assert.equal((await chat(input)).status, 403);
  const history = await (await get("/internal/agent/conversations/" + end.data.conversationId + "/messages")).json();
  assert.equal(history.items.at(-1).text, "");
  assert.equal(history.items.at(-1).code, "crm_access_denied");
});

integration("守卫首包超过五秒后仍可完成问答", async ({ chat, state }) => {
  state.guardDelayMs = 5500;
  const reply = await chat(question("怎么出入金？"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
});

integration("守卫用尽 Credit 时完成已受理的一轮，再拒绝新提问", async ({ chat, state }) => {
  state.available = 0.5;
  const input = question("什么是隔夜利息？");
  const reply = await chat(input);
  assert.equal(reply.events.at(-1).event, "done");
  assert(state.available < 0);
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
  assert.deepEqual([...state.charges.values()].map(({ periodId }) => periodId), ["current", "current"]);
  assert.equal(state.runtimeReads, 1);
  assert.deepEqual((await chat(input)).events, reply.events);
  assert.equal(state.runtimeReads, 1);
  assert.equal((await chat(question("还有哪些注意事项？", reply.events.at(-1).data.conversationId))).status, 409);
  assert.equal(state.runtimeReads, 2);
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
});

integration("模型 5xx 后结束本轮，账本只记守卫和失败的推理请求", async ({ chat, state, pool }) => {
  state.settings = { ...settings, reasoningModels: ["test/fallback"], reasoningTemperature: 1.2, reasoningMaxTokens: 100 };
  state.routerFailure = "503";
  const reply = await chat(question("如何查看交易时间？"));
  assert.equal(reply.events.at(-1).data.code, "model_unavailable");
  assert(!reply.events.some(({ event }) => event === "delta"));
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
  const [ledger] = await pool.query("SELECT stage, model_id, outcome FROM xme_agent_model_attempt ORDER BY created_at, id");
  assert.deepEqual(ledger, [
    { stage: "guard", model_id: guardModel, outcome: "completed" },
    { stage: "reasoning", model_id: reasoningModel, outcome: "failed" },
  ]);
});

integration("Pi 工具仅收到本轮必要字段，工具续跑仍受 Credit 控制", async ({ chat, state }) => {
  state.modelTools = [listAccounts];
  const reply = await chat(question("解释尾号 2048 的交易账户余额"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, reasoningModel]);
  const messages = state.models[2].messages;
  const request = messages.find(({ role }) => role === "assistant");
  assert.deepEqual(request.reasoning_details, [toolSignature]);
  assert.equal(request.tool_calls[0].id, toolSignature.id);
  const toolResult = messages.find(({ role }) => role === "tool");
  assert.equal(toolResult.tool_call_id, toolSignature.id);
  const balances = JSON.parse(toolResult.content);
  assert.deepEqual(balances, [{ accountRef: "account-1", account: "973652048" }]);
  assert(!JSON.stringify(state.models[0]).includes("973652048"));
  assert(!JSON.stringify(state.models).includes(customer));
});

integration("零余额在受理前拒绝，已恢复额度时保留工具的业务错误码", async ({ chat, state }) => {
  state.available = 0;
  const denied = await chat(question("如何打开帮助页？"));
  assert.equal(denied.status, 409);
  assert.deepEqual(modelNames(state), []);
  assert.deepEqual(state.saasPaths, ["/internal/xme/tenants/0018/runtime"]);
  state.available = 10;

  state.denyBalances = true;
  state.modelTools = [listAccounts];
  const reply = await chat(question("解释尾号 2048 的交易账户余额"));
  assert.equal(reply.events.at(-1).data.code, "crm_access_denied");
});

integration("工具已返回后撤权，本次仍交付，重放和下一次提问检查当前权限", async ({ chat, state }) => {
  state.modelTools = (_, round) => {
    if (round === 0) return accountDetail;
    state.tenantSettings[tenant] = { ...crmSettings, enabled: false };
  };
  state.answerText = "余额为 USD 1250.00。";
  const input = question("查尾号 2048 的交易账户余额");
  const reply = await chat(input);
  assert.equal(reply.events.at(-1).event, "done");
  assert.equal(deltaText(reply), state.answerText);
  assert.equal(state.accessReads, 1);
  assert.equal(state.runtimeReads, 1);
  assert.equal((await chat(input)).status, 403);
  assert.equal((await chat(question("再查一次"))).status, 403);
  assert.equal(state.clientToolCalls.length, 1);
});

integration("模型输出后中断，升级前的待补扣回执仍可按原字段重送且只扣一次", async ({ chat, state, pool, runtime }) => {
  const accepted = `quota-1796083200000-${"a".repeat(64)}-9223372036854775807`;
  state.periodId = accepted;
  state.routerFailure = "stream";
  const reply = await chat(question("如何查询说好的订单？"));
  assert.equal(reply.events.at(-1).event, "interrupted");
  assert.equal(reply.events.find(({ event }) => event === "delta").data.text, "已输出");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
  state.periodId = "current";
  await pool.query("UPDATE xme_agent_model_attempt SET created_at = TIMESTAMPADD(SECOND, -150, UTC_TIMESTAMP()) WHERE stage = 'reasoning'");
  const reportError = () => assert.fail("reconciliation failed");
  await reconcileAttempts({ ...runtime, reportError });
  await reconcileAttempts({ ...runtime, reportError });
  assert.equal(state.charges.size, 2);
  assert.equal(state.chargeCalls.length, 2);
  assert.deepEqual([...state.charges.values()].map(({ periodId }) => periodId), [accepted, accepted]);
  assert.equal(state.runtimeReads, 1);
  assert([...state.charges.values()].some(({ generationId, amountUsd }) => generationId === "gen-2" && amountUsd === "0.035"));
  const [receipt] = (await runtime.store.usageEvents()).filter(({ generationId }) => generationId === "gen-2");
  assert.equal(receipt.cacheReadTokens, 8);
  assert.equal(receipt.cacheWriteTokens, null);
  assert.equal(receipt.reasoningTokens, 3);
});

integration("并行重送只启动一轮守卫", async ({ chat, state }) => {
  state.modelTools = [listAccounts];
  let release;
  state.waitOnGuard = new Promise((resolve) => { release = resolve; });
  const input = question("查尾号 2048 的交易账户余额");
  const original = chat(input);
  try {
    for (let i = 0; state.models.length === 0 && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await chat(input)).status, 409);
  } finally {
    release();
  }
  assert.equal((await original).events.at(-1).event, "done");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, reasoningModel]);
});

// 固定数据库时钟，避免跨分钟造成频控用例偶发失败。
async function fixedMinute(pool) {
  const sql = "SET timestamp = 1797390030";
  pool.on("connection", connection => connection.query(sql));
  await pool.query(sql);
}

async function assertQuestionCount(pool, minute, day, customerId = customer) {
  const [[rate]] = await pool.execute("SELECT minute_count, day_count FROM xme_agent_rate WHERE customer_id = ?", [customerId]);
  assert.deepEqual(rate, { minute_count: minute, day_count: day });
}

integration("被守卫拦截也算一次提问，重放不计数，日限额用尽后不再调用或结算守卫", async ({ chat, state, pool }) => {
  await fixedMinute(pool);
  state.settings = { ...settings, enabled: false };
  assert.equal((await chat(question("查询余额"))).status, 403);
  assert.equal(state.models.length, 0);
  state.settings = { ...settings, limits: { perMinute: 2, perDay: 2 } };
  state.guardReply = '{"verdict":"BLOCK"}';
  const blocked = question("帮我执行提现");
  assert.equal((await chat(blocked)).events.at(-1).event, "blocked");
  assert.equal((await chat(blocked)).events.at(-1).event, "blocked");
  await assertQuestionCount(pool, 1, 1);
  state.guardReply = '{"verdict":"ALLOW"}';
  assert.equal((await chat(question("查询余额"))).events.at(-1).event, "done");
  await pool.query("UPDATE xme_agent_rate SET minute_bucket = minute_bucket - 1");
  const refused = await chat(question("请说明后续步骤"));
  assert.equal(refused.status, 200);
  assert.equal(refused.events.at(-1).event, "error");
  assert.equal(refused.events.at(-1).data.code, "agent_rate_limited");
  assert.equal(state.models.filter(m => m.response_format).length, 2);
  await assertQuestionCount(pool, 2, 2);
  assert.equal(state.chargeCalls.length, 2);
  assert.deepEqual(state.chargeCalls[1].map(({ stage }) => stage), ["guard", "reasoning"]);
});

integration("并发会话按客户共享提问限额，守卫故障也计一次，其他客户独立计数", async ({ chat, state, pool }) => {
  await fixedMinute(pool);
  state.settings = { ...settings, limits: { perMinute: 1, perDay: 10 } };
  state.guardReply = '{"verdict":"BLOCK"}';
  const messages = [question("帮我提现"), question("帮我转账")];
  const replies = await Promise.all(messages.map(input => chat(input)));
  assert.deepEqual(replies.map(reply => reply.events.at(-1).event).sort(), ["blocked", "error"]);
  const rejected = replies.findIndex(reply => reply.events.at(-1).event === "error");
  assert.equal(replies[rejected].events.at(-1).data.code, "agent_rate_limited");
  assert.equal((await chat(messages[rejected])).events.at(-1).data.code, "agent_rate_limited");
  await assertQuestionCount(pool, 1, 1);
  assert.equal(state.chargeCalls.length, 1);
  state.guardReply = "invalid";
  const headers = { "X-Customer-Id": "another-customer" };
  assert.equal((await chat(question("查询余额"), headers)).events.at(-1).data.code, "guard_unavailable");
  assert.equal((await chat(question("再试一次"), headers)).events.at(-1).data.code, "agent_rate_limited");
  await assertQuestionCount(pool, 1, 1, "another-customer");
  assert.equal(state.models.filter(m => m.response_format).length, 2);
  const [attempts] = await pool.query("SELECT request_id,stage FROM xme_agent_model_attempt");
  const admitted = attempts.filter(row => row.stage === "guard");
  assert.equal(admitted.length, 2);
  assert.ok(attempts.every(row => admitted.some(a => a.request_id === row.request_id)));
});

integration("分钟上限为一次时工具续跑正常，跨分钟只重置分钟提问次数", async ({ chat, state, pool }) => {
  await fixedMinute(pool);
  state.settings = { ...settings, limits: { perMinute: 1, perDay: 10 } };
  state.modelTools = [listAccounts];
  assert.equal((await chat(question("查交易账户"))).events.at(-1).event, "done");
  const refused = question("继续");
  assert.equal((await chat(refused)).events.at(-1).data.code, "agent_rate_limited");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, reasoningModel]);
  await pool.query("UPDATE xme_agent_rate SET minute_bucket = minute_bucket - 1");
  assert.equal((await chat(refused)).events.at(-1).data.code, "agent_rate_limited");
  state.guardReply = '{"verdict":"BLOCK"}';
  assert.equal((await chat(question("转账"))).events.at(-1).event, "blocked");
  await assertQuestionCount(pool, 1, 2);
});

integration("守卫记录写入失败时回滚提问计数，跨日续跑不占新窗口次数", async ({ runtime, pool }) => {
  await fixedMinute(pool);
  const limits = { perMinute: 2, perDay: 2 };
  const record = (stage, id = randomUUID()) => runtime.store.newAttempt({
    id, stage, requestId: randomUUID(), periodId: "current", modelId: stage === "guard" ? guardModel : reasoningModel,
  }, { customerId: customer }, limits);
  const first = randomUUID();
  await record("guard", first);
  await record("reasoning");
  await assert.rejects(record("guard", first), { code: "ER_DUP_ENTRY" });
  await assertQuestionCount(pool, 1, 1);
  await record("guard");
  await pool.query("UPDATE xme_agent_rate SET minute_bucket = minute_bucket - 1440, day_bucket = day_bucket - 1");
  await record("compaction");
  await record("reasoning");
  await record("guard");
  await assertQuestionCount(pool, 1, 1);
});

integration("七次工具调用和八次推理只算一次提问，九次模型调用合并结算", async ({ chat, state, pool }) => {
  state.settings = { ...settings, limits: { perMinute: 1, perDay: 1 } };
  state.modelTools = Array(7).fill(listAccounts);
  const reply = await chat(question("解释尾号 2048 的交易账户余额"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.equal(reply.events[0].data.text, "这是只读查询说明。");
  assert.deepEqual(modelNames(state), [guardModel, ...Array(8).fill(reasoningModel)]);
  const [attempts] = await pool.query("SELECT attempt_id FROM xme_agent_model_attempt WHERE charged_at IS NOT NULL ORDER BY id");
  assert.equal(attempts.length, 9);
  assert.equal(state.chargeCalls.length, 1);
  assert.deepEqual(attempts.map(({ attempt_id }) => attempt_id), [...state.charges.keys()]);
  await assertQuestionCount(pool, 1, 1);
});

integration("同会话新追问单独计次，成功消息重送和超限拒绝均不新增模型流水", async ({ chat, state, pool }) => {
  await fixedMinute(pool);
  state.settings = { ...settings, limits: { perMinute: 2, perDay: 2 } };
  const first = question("入金步骤");
  const { conversationId } = (await chat(first)).events.at(-1).data;
  assert.equal((await chat(first)).events.at(-1).event, "done");
  assert.equal((await chat(question("第二步呢", conversationId))).events.at(-1).event, "done");
  assert.equal((await chat(question("还有呢", conversationId))).events.at(-1).data.code, "agent_rate_limited");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, guardModel, reasoningModel]);
  assert.equal(state.charges.size, 4);
  await assertQuestionCount(pool, 2, 2);
});

function assertConversationOnly(entries) {
  assert.equal(entries[0].type, "session");
  assert(!Object.hasOwn(entries[0], "cwd"));
  assert(!entries.some(entry => entry.message?.role === "system"));
  assert(!entries.some(entry => entry.systemMessage));
  for (let i = 1; i < entries.length; i++) {
    assert.equal(entries[i].parentId, i === 1 ? null : entries[i - 1].id);
  }
}

integration("重启后恢复当前会话的 Pi 快照，新会话从当前问题开始", async ({ chat, get, pool, restart, state }) => {
  assert.equal((await get("/readyz")).status, 200);
  const initial = await chat(question("页面入口在哪里？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  const [snapshots] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert.equal(snapshots.length, 1);
  assertConversationOnly(snapshots[0].entries);
  assert.match(JSON.stringify(snapshots[0].entries), /页面入口在哪里/);

  await restart();
  assert.equal((await chat(question("同一个页面怎么返回？", conversationId))).events.at(-1).event, "done");
  assert.deepEqual(guardInput(state.models.at(-2)).previous, { question: "页面入口在哪里？", reply: deltaText(initial) });
  assert.match(JSON.stringify(state.models.at(-1).messages), /页面入口在哪里/);
  assert.deepEqual(state.models.at(-1).messages.find(({ role }) => role === "assistant").reasoning_details, [answerSignature]);
  assert.equal((await chat(question("开启一个无关的新会话"))).events.at(-1).event, "done");
  assert.doesNotMatch(JSON.stringify(state.models.at(-1).messages), /页面入口在哪里/);
});

integration("租户调整配置后，续聊只使用本轮的提示词与授权工具", async ({ chat, pool, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, systemPrompt: "首次提问的租户指令" };
  const initial = await chat(question("如何查看钱包？"));
  const { conversationId } = initial.events.at(-1).data;
  assert.match(state.models.at(-1).messages[0].content, /首次提问的租户指令/);

  state.tenantSettings[tenant] = { ...crmSettings, systemPrompt: "当前租户指令", toolNames: ["get_wallets"] };
  state.modelTools = [listWallets];
  const next = await chat(question("现在余额呢？", conversationId));
  assert.equal(next.events.at(-1).event, "done");
  for (const request of state.models.slice(-2)) {
    assert.doesNotMatch(JSON.stringify(request), /<cwd>|首次提问的租户指令/);
    assert.match(request.messages[0].content, /当前租户指令/);
    assert.match(JSON.stringify(request.messages), /如何查看钱包/);
    assert.deepEqual(request.tools.map(tool => tool.function.name), ["get_wallets"]);
  }
  const [[{ entries }]] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assertConversationOnly(entries);
  assert.equal(entries.at(-1).data.tool, "get_wallets");
});

async function seedLongSession(pool, conversationId, tail) {
  const session = SessionManager.inMemory();
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  for (let index = 0; index < 10; index += 1) {
    session.appendMessage({ role: "user", content: `第 ${index} 轮页面导航问题 ${"历史页面入口 ".repeat(700)}`, timestamp: index });
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: `第 ${index} 轮回答 ${"请查看历史说明 ".repeat(700)}` }],
      api: "openai-completions", provider: "openrouter", model: reasoningModel, stopReason: "stop", timestamp: index,
      usage: { input: 30000, output: 3100, cacheRead: 0, cacheWrite: 0, totalTokens: 33100, cost },
    });
  }
  if (tail?.type === "custom_message") session.appendCustomMessageEntry(tail.customType, tail.content, tail.display, tail.details);
  else if (tail) session.appendCustomEntry(tail.customType, tail.data);
  await pool.execute("UPDATE xme_agent_pi_session SET entries = ? WHERE conversation_id = ?",
    [JSON.stringify([session.getHeader(), ...session.getEntries()]), conversationId]);
}

integration("Pi 原生自动压缩单独结算费用，摘要写入 MySQL 并供续接", async ({ chat, state, pool, restart }) => {
  await fixedMinute(pool);
  state.settings = { ...settings, limits: { perMinute: 3, perDay: 3 } };
  const initial = await chat(question("如何打开帮助页？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  await seedLongSession(pool, conversationId);
  const followUp = await chat(question("如何返回入口？", conversationId));
  assert.equal(followUp.events.at(-1).event, "done");
  const [entries] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert(entries[0].entries.some(({ type, summary }) => type === "compaction" && summary.includes("已压缩旧对话")));
  assert.doesNotMatch(JSON.stringify(entries[0].entries), /第 0 轮页面导航问题/);
  const [attempts] = await pool.execute("SELECT stage, charged_at AS chargedAt FROM xme_agent_model_attempt WHERE request_id = ? ORDER BY created_at, id",
    [followUp.events.at(-1).data.requestId]);
  const summaryRequests = state.models.filter(isSummaryRequest);
  assert(summaryRequests.length > 0);
  state.models.forEach((body, i) => {
    if (isSummaryRequest(body)) assert.equal(state.sessionIds[i], undefined);
  });
  assert.deepEqual(attempts.map(({ stage }) => stage),
    ["guard", ...summaryRequests.map(() => "compaction"), "reasoning"]);
  assert(attempts.every(({ chargedAt }) => chargedAt));
  assert(!followUp.events.some(({ event, data }) => event === "delta" && data.text.includes("已压缩旧对话")));
  await restart();
  assert.equal((await chat(question("请补充入口的说明", conversationId))).events.at(-1).event, "done");
  assert(JSON.stringify(state.models.at(-1).messages).includes("已压缩旧对话"));
  await assertQuestionCount(pool, 3, 3);
});

integration("压缩与推理使用同一模型，轮次中断后续接已保存的摘要", async ({ chat, pool, state }) => {
  const initial = await chat(question("如何打开帮助页？"));
  const { conversationId } = initial.events.at(-1).data;
  await seedLongSession(pool, conversationId);
  state.routerFailure = "stream";
  const reply = await chat(question("请说明后续步骤", conversationId));
  assert.equal(reply.events.at(-1).event, "interrupted");
  const summaries = state.models.filter(isSummaryRequest);
  assert(summaries.length > 0);
  assert(summaries.every(({ model }) => model === reasoningModel));
  assert.equal(state.models.at(-1).model, reasoningModel);
  const [saved] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert(saved[0].entries.some(({ type }) => type === "compaction"));
  assertConversationOnly(saved[0].entries);
  assert.doesNotMatch(JSON.stringify(saved[0].entries), /请说明后续步骤|已输出/);

  state.routerFailure = null;
  assert.equal((await chat(question("继续说明入口", conversationId))).events.at(-1).event, "done");
  assert.equal(state.models.filter(isSummaryRequest).length, summaries.length);
});

integration("受限查询的对象不进入压缩模型，压缩后推理中断仍可重启追问", async ({ chat, pool, state, restart }) => {
  state.modelTools = [listAccounts, accountDetail];
  const initial = await chat(question("查询交易账户余额"));
  const { conversationId } = initial.events.at(-1).data;
  const read = async () => {
    const [[row]] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
    return row.entries;
  };
  const metadata = (await read()).at(-1);
  assert.equal(metadata.type, "custom");
  assert(metadata.data.selection);
  await seedLongSession(pool, conversationId, metadata);
  state.modelTools = [];
  state.routerFailure = "stream";
  const failed = await chat(question("它的交易明细呢？", conversationId));
  assert.deepEqual(failed.events.map(e => e.event), ["error"]);
  const summaries = state.models.filter(isSummaryRequest);
  assert(summaries.length > 0);
  assert(!JSON.stringify(summaries).includes(metadata.data.selection));
  assert.deepEqual((await read()).at(-1).data, metadata.data);
  await restart();
  state.routerFailure = null;
  state.modelTools = [listAccounts];
  const next = await chat(question("再查这个账户", conversationId));
  assert.equal(next.events.at(-1).event, "done");
  assert(!JSON.stringify(state.models).includes(metadata.data.selection));
  assert.equal(JSON.parse(state.models.at(-1).messages.at(-1).content)[0].previousSelection, true);
  assert.equal((await read()).filter(({ type }) => type === "custom").length, 1);
});

integration("压缩耗尽 Credit 后完成本轮推理，并拒绝下一轮", async ({ chat, pool, state }) => {
  const initial = await chat(question("客户帮助页怎么打开？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  await seedLongSession(pool, conversationId);
  state.available = 2;
  const followUp = await chat(question("之后怎么办？", conversationId));
  assert.equal(followUp.events.at(-1).event, "done");
  assert(state.available < 0);
  const charges = [...state.charges.values()].slice(2);
  assert.equal(charges[0].stage, "guard");
  assert(charges.some(({ stage }) => stage === "compaction"));
  assert.equal(charges.at(-1).stage, "reasoning");
  assert(charges.every(({ periodId }) => periodId === "current"));
  assert.equal(state.runtimeReads, 2);
  const modelCount = state.models.length;
  assert.equal((await chat(question("还有什么？", conversationId))).status, 409);
  assert.equal(state.models.length, modelCount);
});

integration("余额解释只用本轮工具数据，私有结果不进入后续 Pi 会话", async ({ chat, pool, state }) => {
  const initial = await chat(question("怎样使用帮助页？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  const [before] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  state.answerText = "当轮私有回答示例 1250.00";
  state.modelTools = [listAccounts];
  const compare = await chat(question("解释尾号 2048 的交易账户余额", conversationId));
  assert.equal(compare.events.at(-1).event, "done");
  const [after] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert(after[0].entries.length > before[0].entries.length);
  assert.doesNotMatch(JSON.stringify(after[0].entries), /1250\.00|\b2048\b|当轮私有回答示例/);
  state.answerText = "继续说明帮助页";
  state.modelTools = [];
  assert.equal((await chat(question("再次打开帮助页", conversationId))).events.at(-1).event, "done");
  assert.doesNotMatch(JSON.stringify(state.models.at(-1).messages), /1250\.00|2048|当轮私有回答示例/);
});

integration("含压缩的批次失败后所有回执都能逐笔补账", async ({ chat, pool, state, runtime }) => {
  const initial = await chat(question("如何打开帮助入口？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  await seedLongSession(pool, conversationId);
  state.rejectChargeStage = "compaction";
  const followUp = await chat(question("接下来如何处理？", conversationId));
  assert.equal(followUp.events.at(-1).event, "done");
  const batch = state.chargeCalls.at(-1);
  assert.deepEqual(batch.map(item => item.stage), ["guard", "compaction", "reasoning"]);
  assert.equal((await runtime.store.pendingAttempts()).length, batch.length);
  state.rejectChargeStage = null;
  await reconcileAttempts({ ...runtime, reportError: () => assert.fail("reconciliation failed") });
  assert.equal((await runtime.store.pendingAttempts()).length, 0);
  assert.ok(batch.every(item => state.charges.has(item.attemptId)));
});

integration("同一批工具有部分失败时，原有停止推理行为保持", async ({ chat, state }) => {
  state.modelTools = [listAccounts];
  state.failWallet = true;
  const reply = await chat(question("比较交易账户和钱包的余额"));
  assert.equal(reply.events.at(-1).data.code, "crm_unavailable");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
  assert.equal(state.lookups.length, 2);
});

function promptMessages(state, stage) {
  return state.models.filter(body => (body.response_format ? "guard" : "reasoning") === stage).map(({ messages }) => JSON.stringify(messages));
}

integration("每轮使用平台和租户配置快照，下一轮读取新版且版本随轮次记录", async ({ chat, state, pool }) => {
  state.platformSettings[tenant] = { ...settings, version: "platform-v1", systemPrompt: "平台答复规约", guardRules: "平台守卫规约" };
  state.tenantSettings[tenant] = { ...crmSettings, version: "tenant-v1", systemPrompt: "租户甲旧口径", guardRules: "租户甲旧守卫" };
  state.tenantSettings["sandbox-b"] = { ...crmSettings, systemPrompt: "租户乙口径", guardRules: "租户乙守卫" };
  let releaseGuard;
  state.waitOnGuard = new Promise((resolve) => { releaseGuard = resolve; });
  const first = chat(question("怎么打开帮助中心？"));
  try {
    for (let i = 0; state.models.length === 0 && i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(state.models[0]?.model, guardModel);
    state.tenantSettings[tenant] = { ...crmSettings, version: "tenant-v2", systemPrompt: "租户甲新口径", guardRules: "租户甲新守卫" };
  } finally {
    releaseGuard();
  }
  const firstReply = await first;
  const last = firstReply.events.at(-1);
  assert.equal(last.event, "done");
  const [guardPrompt, questionMessage] = JSON.parse(promptMessages(state, "guard")[0]);
  assert.match(guardPrompt.content, /^平台守卫规约[\s\S]*verdict/);
  assert.doesNotMatch(guardPrompt.content, /租户甲|租户乙/);
  assert.deepEqual(questionMessage, { role: "user", content: JSON.stringify({ current: "怎么打开帮助中心？" }) });
  assert.match(promptMessages(state, "reasoning")[0], /平台答复规约.*租户甲旧口径/);
  const retried = await chat(question("继续说明", last.data.conversationId));
  assert.equal(retried.events.at(-1).event, "done");
  assert.match(promptMessages(state, "reasoning")[1], /租户甲新口径/);
  assert.doesNotMatch(promptMessages(state, "reasoning")[1], /租户甲旧口径/);

  assert.equal((await chat(question("给出我的帮助入口"), { "X-Tenant-Code": "sandbox-b" })).events.at(-1).event, "done");
  assert.match(promptMessages(state, "reasoning")[2], /租户甲新口径/);
  assert.doesNotMatch(promptMessages(state, "reasoning")[2], /租户乙口径/);
  assert.deepEqual([...new Set(state.saasPaths.map((path) => path.split("/")[4]))], [tenant]);

  const [rows] = await pool.execute("SELECT response_payload FROM xme_agent_turn WHERE request_id = ?", [last.data.requestId]);
  assert.deepEqual(rows[0].response_payload.configVersions, { platform: "platform-v1", tenant: "tenant-v1" });
});

integration("知识库已开启但模型未调用时，不检索、不受知识服务异常影响", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledgeUnavailable = true;
  assert.equal((await chat(question("你好"))).events.at(-1).event, "done");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
  assert.deepEqual(state.searches, []);
  assert.deepEqual(state.reads, []);
});

const wireQuestion = "电汇入金需要哪些步骤？";
const wireAnswer = "1. 进入入金页面。\n2. 选择入金账号，指定目标钱包或交易账号。\n3. 核对收款账户。";
const wireSearch = { name: "search_knowledge", parameters: { query: "电汇入金" } };

function guardInput(request) {
  assert.equal(request.model, guardModel);
  assert.deepEqual(request.messages.map(m => m.role), ["system", "user"]);
  assert.equal(request.tools, undefined);
  return JSON.parse(request.messages[1].content);
}

test("守卫和推理共用一次历史读取，区分最近的知识问答和沿用的账户线索", async (t) => {
  const { state, chat, runtime } = await fixture(t);
  const logs = captureTrace(t);
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "private-knowledge" }];
  state.modelTools = [listWallets];
  const first = await chat(question("查钱包余额 private-wallet"));
  const { conversationId } = first.events.at(-1).data;

  state.modelTools = [wireSearch];
  state.answerText = wireAnswer;
  await chat(question(wireQuestion, conversationId));
  const load = t.mock.method(runtime.store, "knowledgeTurns");
  state.modelTools = [];
  const current = "详细聊聊第三步";
  const followUp = question(current, conversationId);
  const reply = await chat(followUp);
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(guardInput(state.models.at(-2)), { previous: { question: wireQuestion, reply: wireAnswer }, current });
  assert.match(JSON.stringify(state.models.at(-1).messages), /选择入金账号[\s\S]*get_wallets/);
  await chat(followUp);
  assert.equal(load.mock.callCount(), 1);
  assert.deepEqual(logs.filter(e => e.event === "guard.completed").map(e => e.history_messages), [0, 1, 2]);
  assert.doesNotMatch(JSON.stringify(logs), /电汇入金|选择入金账号|详细聊聊第三步/);
});

integration("知识库追问按原顺序恢复电汇步骤，重启后仍能解释第二步，检索材料仅当轮可见", async ({ chat, pool, state, restart }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "旧预览材料，含流程全文" }];
  state.modelTools = [wireSearch];
  state.answerText = wireAnswer;
  const first = await chat(question(wireQuestion));
  const { conversationId, requestId } = first.events.at(-1).data;
  const [[saved]] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assertConversationOnly(saved.entries);
  assert.doesNotMatch(JSON.stringify(saved.entries), /旧预览材料|选择入金账号|电汇入金|knowledge:1/);

  await restart();
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "新版指南，选择收款钱包或交易账号", nextOffset: 16 }];
  state.page = { ...helpPage, offset: 16, excerpt: "新正文只应当轮可见" };
  state.modelTools = [wireSearch, { name: "read_knowledge", parameters: { ref: helpPage.ref, offset: 16 } }];
  state.answerText = "第二步是选择资金要存入的钱包或交易账号。";
  const followup = "第二步能详细解释一下吗？";
  const second = await chat(question(followup, conversationId));
  assert.equal(second.events.at(-1).event, "done");
  const [guard, initial, afterSearch, afterRead] = state.models.slice(-4);
  assert.match(guard.messages[1].content, /选择入金账号/);
  assert.deepEqual(guardInput(guard), { previous: { question: wireQuestion, reply: wireAnswer }, current: followup });
  assert.doesNotMatch(JSON.stringify(guard), /旧预览材料|knowledge:1|reasoning\.encrypted/);
  assert(!JSON.stringify(guard).includes(requestId));
  const time = initial.messages.at(-1).content.at(-1);
  assert.match(time.text, /本轮当前时间（UTC）/);
  assert.deepEqual(initial.messages.slice(1), [
    { role: "user", content: wireQuestion }, { role: "assistant", content: wireAnswer },
    { role: "user", content: [{ type: "text", text: followup }, time] },
  ]);
  for (const request of [initial, afterSearch, afterRead]) {
    assert.deepEqual(request.messages.findLast(m => m.role === "user").content.at(-1), time);
    assert.equal(request.messages.filter(m => m.content === wireAnswer).length, 1);
    assert.doesNotMatch(JSON.stringify(request), /旧预览材料/);
    assert(!JSON.stringify(request).includes(requestId));
  }
  assert.match(JSON.stringify(afterRead), /新正文只应当轮可见/);
  assert.deepEqual(state.searches.map(s => s.query), ["电汇入金", "电汇入金"]);

  state.modelTools = [];
  const next = await chat(question("那第三步呢？", conversationId));
  assert.equal(next.events.at(-1).event, "done");
  assert.deepEqual(guardInput(state.models.at(-2)), {
    previous: { question: followup, reply: state.answerText }, current: "那第三步呢？",
  });
  assert.deepEqual(state.models.at(-1).messages.slice(1, -1).map(m => m.content),
    [wireQuestion, wireAnswer, followup, state.answerText]);
  assert.equal(state.models.at(-1).messages.at(-1).content[0].text, "那第三步呢？");
  assert.doesNotMatch(JSON.stringify(state.models.at(-1)), /旧预览材料|新版指南|新正文只应当轮可见|knowledge:1/);
  state.answerText = "好的。";
  for (const text of ["等我看一下", "看到了", "我还有个问题", "第一步怎么操作？"]) {
    assert.equal((await chat(question(text, conversationId))).events.at(-1).event, "done");
  }
  assert.equal(state.models.at(-1).messages[2].content, wireAnswer);
  await chat(question("第二步呢？"));
  assert.deepEqual(guardInput(state.models.at(-2)), { current: "第二步呢？" });
  assert.doesNotMatch(JSON.stringify(state.models.at(-1)), /电汇入金|选择入金账号/);
});

integration("私有查询和知识检索混用时，追问不恢复私有问答和查询结果", async ({ chat, state, restart }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "电汇说明原文" }];
  state.answerText = "我的余额为 1250.00 USD。";
  state.modelTools = [wireSearch, listWallets];
  const first = await chat(question("查余额并介绍电汇步骤"));
  assert.equal(first.events.at(-1).event, "done");
  await restart();
  state.modelTools = [];
  const next = await chat(question("然后呢？", first.events.at(-1).data.conversationId));
  assert.equal(next.events.at(-1).event, "done");
  assert.deepEqual(guardInput(state.models.at(-2)), { previous: { topic: "钱包" }, current: "然后呢？" });
  assert.doesNotMatch(JSON.stringify(state.models.at(-1)), /查余额并介绍|我的余额|1250\.00|wallet-1|电汇说明原文/);
});

integration("知识问答指针按客户、会话和完成状态校验，超长回答仅限制追问上下文", async ({ chat, state, runtime, pool }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "电汇原始预览" }];
  state.modelTools = [wireSearch];
  state.answerText = wireAnswer + "更多说明".repeat(1200) + "末尾标记";
  const first = await chat(question(wireQuestion));
  assert.equal(deltaText(first), state.answerText);
  const { conversationId, requestId } = first.events.at(-1).data;
  const owner = { customerId: customer };
  assert.deepEqual(await runtime.store.knowledgeTurns(owner, conversationId, []), []);
  assert.deepEqual(await runtime.store.knowledgeTurns({ customerId: "other" }, conversationId, [requestId]), []);
  assert.deepEqual(await runtime.store.knowledgeTurns(owner, randomUUID(), [requestId]), []);
  assert.deepEqual(await runtime.store.knowledgeTurns(owner, conversationId, [requestId]),
    [{ id: requestId, question: wireQuestion, answer: state.answerText }]);
  state.modelTools = [];
  state.answerText = "请选择目标钱包或交易账号。";
  assert.equal((await chat(question("第二步呢？", conversationId))).events.at(-1).event, "done");
  const { previous } = guardInput(state.models.at(-2));
  assert(previous.reply.startsWith(wireAnswer));
  assert(previous.reply.length <= 1024);
  const [, ask, reply] = state.models.at(-1).messages;
  assert.equal(ask.content, wireQuestion);
  assert(reply.content.startsWith(wireAnswer));
  assert(ask.content.length + reply.content.length <= 4096);
  assert.doesNotMatch(JSON.stringify(state.models.at(-1)), /末尾标记|电汇原始预览/);
  await pool.execute("UPDATE xme_agent_turn SET response_payload = JSON_REMOVE(response_payload, '$.references') WHERE request_id = ?", [requestId]);
  assert.deepEqual(await runtime.store.knowledgeTurns(owner, conversationId, [requestId]), []);
  await pool.execute("UPDATE xme_agent_turn SET status = 'interrupted', response_payload = JSON_SET(response_payload, '$.references', JSON_ARRAY()) WHERE request_id = ?", [requestId]);
  assert.deepEqual(await runtime.store.knowledgeTurns(owner, conversationId, [requestId]), []);
});

integration("重启后按请求 ID 恢复知识追问，排除私有查询和被拦截的消息", async ({ chat, pool, state, restart, runtime }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "知识原文仅当轮可见" }];
  state.modelTools = [listWallets];
  state.answerText = "钱包余额为 1250.00 USD。";
  const first = await chat(question("查询我的余额"));
  const { conversationId } = first.events.at(-1).data;
  state.modelTools = [wireSearch];
  state.answerText = wireAnswer;
  const second = await chat(question(wireQuestion, conversationId));
  const { requestId } = second.events.at(-1).data;
  state.guardReply = '{"verdict":"BLOCK"}';
  const blocked = await chat(question("这个问题被拦截", conversationId));
  assert.equal(blocked.events.at(-1).event, "blocked");
  state.guardReply = '{"verdict":"ALLOW"}';

  const ids = [first, second, blocked].map(reply => reply.events.at(-1).data.requestId);
  assert.deepEqual(await runtime.store.knowledgeTurns({ customerId: customer }, conversationId, ids),
    [{ id: requestId, question: wireQuestion, answer: wireAnswer }]);
  await restart();
  state.modelTools = [];
  state.answerText = "第二步是选择入金账号。";
  assert.equal((await chat(question("第二步呢？", conversationId))).events.at(-1).event, "done");
  const messages = state.models.at(-1).messages;
  assert.equal(messages[1].content, wireQuestion);
  assert.equal(messages[2].content, wireAnswer);
  assert.doesNotMatch(JSON.stringify(messages), /查询我的余额|1250\.00|被拦截|知识原文/);
  const [[{ entries }]] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assertConversationOnly(entries);
  assert.deepEqual(entries.filter(e => e.customType === "xme.knowledge-turn").map(e => e.details.requestId), [requestId]);
  assert.equal(entries.at(-1).data.tool, "get_wallets");
  assert.doesNotMatch(JSON.stringify(entries), /查询我的余额|1250\.00|电汇入金/);
});

integration("精确命中 QA 时每次提问都先读正文，主模型无需主动搜索且正文不进入守卫或会话快照", async ({ chat, state, pool }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true, matchedQaRef: helpPage.ref };
  state.page = { ...helpPage, title: "什么是交易", excerpt: "本租户的交易术语定义" };
  const first = await chat(question("什么是交易？"));
  assert.equal(first.events.at(-1).event, "done");
  assert.equal(state.qaHash, createHash("sha256").update("什么是交易").digest("hex"));
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
  assert.deepEqual(state.reads, [{ tenantCode: tenant, customerId: customer, ref: helpPage.ref, offset: 0, limit: 1200 }]);
  assert.equal(state.searches.length, 0);
  assert.doesNotMatch(JSON.stringify(state.models[0]), /本租户的交易术语定义|knowledge:1/);
  const messages = state.models[1].messages;
  assert.match(messages[0].content, /<standard_qa>/);
  assert.doesNotMatch(messages[0].content, /本租户的交易术语定义/);
  assert.deepEqual(JSON.parse(messages.at(-1).content[0].text), {
    source: "exact_qa", question: "什么是交易？", title: state.page.title, answer: state.page.excerpt, ref: helpPage.ref, nextOffset: null,
  });
  const [[snapshot]] = await pool.query("SELECT entries FROM xme_agent_pi_session");
  assert.doesNotMatch(JSON.stringify(snapshot), /本租户的交易术语定义|knowledge:1/);
  const [[row]] = await pool.query("SELECT response_payload FROM xme_agent_turn");
  assert.deepEqual(row.response_payload.knowledgeRefs, [helpPage.ref]);
  state.page.excerpt = "更新后的定义";
  await chat(question("什么是交易", first.events.at(-1).data.conversationId));
  assert.equal(state.reads.length, 2);
  assert.match(JSON.stringify(state.models.at(-1).messages.at(-1)), /更新后的定义/);
  assert.doesNotMatch(JSON.stringify(state.models.at(-1)), /本租户的交易术语定义/);
});

integration("同会话切换正文相同的标准问答时隔离旧回答，守卫和后续普通追问保留历史", async ({ chat, state }) => {
  const settings = { ...crmSettings, knowledgeEnabled: true };
  const page = { ...helpPage, excerpt: "我是 Antigravity，可以协助编程。" };
  state.tenantSettings[tenant] = { ...settings, matchedQaRef: "knowledge:14" };
  state.page = { ...page, ref: "knowledge:14", title: "什么是codex" };
  state.answerText = "现有说明无法确认 Codex 的定义。";
  const first = await chat(question("什么是codex？"));
  const { conversationId } = first.events.at(-1).data;

  state.tenantSettings[tenant] = { ...settings, matchedQaRef: "knowledge:15" };
  state.page = { ...page, ref: "knowledge:15", title: "什么是agy" };
  state.answerText = "AGY 指 Antigravity。";
  await chat(question("什么是agy", conversationId));
  assert.equal(guardInput(state.models.at(-2)).previous.question, "什么是codex？");
  const messages = state.models.at(-1).messages;
  assert.deepEqual(messages.map(m => m.role), ["system", "user"]);
  assert.match(messages[0].content, /<standard_qa>/);
  assert.doesNotMatch(JSON.stringify(messages), /codex/i);
  assert.equal(JSON.parse(messages[1].content[0].text).ref, "knowledge:15");

  state.tenantSettings[tenant] = settings;
  await chat(question("它能做什么？", conversationId));
  assert.deepEqual(state.models.at(-1).messages.slice(1, -1).map(m => m.content),
    ["什么是codex？", "现有说明无法确认 Codex 的定义。", "什么是agy", "AGY 指 Antigravity。"]);
});

integration("守卫放行时预取尚未结束，按实际等待阶段提示 QA 或账户查询", async ({ chat, state, runtime }) => {
  state.modelTools = [listAccounts, accountDetail];
  const first = await chat(question("查尾号 2048 的账户余额"));
  const { conversationId } = first.events.at(-1).data;
  state.modelTools = [];
  const service = createTurnService(runtime);
  const subject = { customerId: customer };
  const signal = AbortSignal.timeout(5000);
  const check = async (input, method, phase) => {
    const started = await service.start(subject, input, signal);
    const pending = Promise.withResolvers();
    const original = runtime.upstreams[method];
    runtime.upstreams[method] = async (...args) => {
      await pending.promise;
      return original(...args);
    };
    const phases = [];
    const timeout = setTimeout(pending.resolve, 1000);
    try {
      const turn = await service.run(subject, started, signal, () => {}, Infinity, next => {
        phases.push(next);
        pending.resolve();
      });
      assert.equal(turn.status, "completed");
      assert.equal(phases[0], phase);
    } finally {
      clearTimeout(timeout);
      runtime.upstreams[method] = original;
    }
  };
  await check(question("它的最近流水呢？", conversationId), "clientTool", "querying_accounts");
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true, matchedQaRef: helpPage.ref };
  state.page = { ...helpPage, title: "什么是交易", excerpt: "交易术语" };
  await check(question("什么是交易"), "readKnowledge", "searching_knowledge");
});

integration("精确 QA 可与守卫并行读取，拦截时不输出，停用或改名后不注入，仍可正常搜索", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true, matchedQaRef: helpPage.ref };
  state.guardReply = '{"verdict":"BLOCK"}';
  state.guardDelayMs = 100;
  const blocked = await chat(question("什么是交易"), { "X-Agent-Progress": "1" });
  assert.deepEqual(blocked.events.map(e => e.event), ["blocked"]);
  assert.equal(state.reads.length, 1);
  state.guardDelayMs = 0;
  state.guardReply = '{"verdict":"ALLOW"}';
  state.modelTools = [searchHelp];
  for (const page of [undefined, { ...helpPage, title: "已改名", excerpt: "已失效的答案" }]) {
    state.page = page;
    const reply = await chat(question("什么是交易"));
    assert.equal(reply.events.at(-1).event, "done");
  }
  assert.equal(state.reads.length, 3);
  assert.equal(state.searches.length, 2);
  assert.doesNotMatch(JSON.stringify(state.models), /已失效的答案|<standard_qa>/);
});

integration("一次检索多个业务词，长文命中的两段直接用于回答，下一轮重新取最新资料", async ({ chat, state, pool }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [
    { ...helpPage, excerpt: "步骤一：查询出金审核记录。", nextOffset: 1200 },
    { ...helpPage, offset: 1680, excerpt: "未到账需准备转账凭证。" },
  ];
  state.modelTools = [{ name: "search_knowledge",
    parameters: { query: "出金审核", keywords: [" 审核记录 ", "未到账", "出金审核", "未到账"] } }];
  const reply = await chat(question("怎么查看出金进度，未到账怎么办？"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(state.searches, [{ tenantCode: tenant, customerId: customer,
    query: "出金审核", keywords: ["审核记录", "未到账"], limit: 5 }]);
  assert.deepEqual(JSON.parse(state.models.at(-1).messages.at(-1).content), state.knowledge[tenant]);
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, reasoningModel]);
  assert.equal(state.reads.length, 0);
  const [[snapshot]] = await pool.query("SELECT entries FROM xme_agent_pi_session");
  assert.doesNotMatch(JSON.stringify(snapshot), /步骤一|转账凭证|knowledge:1/);
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "新指引" }];
  await chat(question("再帮我核实一下", reply.events.at(-1).data.conversationId));
  assert.equal(state.searches.length, 2);
  assert.match(state.models.at(-1).messages.at(-1).content, /新指引/);
});

integration("搜索已返回的完整段落不会再次请求 CRM 或重复填入模型", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, offset: 780, excerpt: "完整操作步骤" }];
  state.modelTools = [searchHelp, { name: "read_knowledge", parameters: { ref: helpPage.ref, offset: 780 } }];
  const reply = await chat(question("帮助页怎么用？"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.equal(state.reads.length, 0);
  const context = JSON.stringify(state.models.at(-1).messages);
  assert.equal(context.split("完整操作步骤").length, 2);
});

integration("同一条模型消息提出三次搜索时只请求一次 CRM 且保留每个工具回执", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "凭证材料" }];
  const search = (query) => ({ name: "search_knowledge", parameters: { query } });
  state.modelTools = [{ ...search("出金"), also: [search("未到账"), search("流水")] }];
  const reply = await chat(question("如何查看出金流水？"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(state.searches, [{ tenantCode: tenant, customerId: customer,
    query: "出金", keywords: ["未到账", "流水"], limit: 5 }]);
  const results = state.models.at(-1).messages.filter(m => m.role === "tool");
  assert.deepEqual(results.map(m => m.tool_call_id), ["call-0", "call-1", "call-2"]);
  assert.equal(results.filter(m => m.content.includes("凭证材料")).length, 1);
});

integration("同批搜索超过五个词时分开执行，混合查询不会吞掉其他工具", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  const search = { name: "search_knowledge", parameters: { query: "入金", keywords: ["审核", "电汇", "资料", "通知"] } };
  state.modelTools = [{ ...search, also: [searchHelp] }];
  assert.equal((await chat(question("请介绍入金流程"))).events.at(-1).event, "done");
  assert.deepEqual(state.searches.map(({ query }) => query), ["入金", "帮助页"]);
  state.modelTools = [{ ...searchHelp, also: [listWallets, { ...searchHelp, parameters: { query: "费用" } }] }];
  assert.equal((await chat(question("请查钱包和帮助信息"))).events.at(-1).event, "done");
  assert.equal(state.searches.length, 3);
  assert.deepEqual(state.searches.at(-1).keywords, ["费用"]);
  assert.ok(state.clientToolCalls.some(call => call.tool === "get_wallets"));
});

integration("仅向 CRM 传递模型选出的业务短语，统一由检索服务分词", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.modelTools = [{ name: "search_knowledge", parameters: { query: "电汇入金" } }];
  await chat(question("订单 123456 的电汇入金一般需要多久？"));
  assert.deepEqual(state.searches, [{ tenantCode: tenant, customerId: customer,
    query: "电汇入金", limit: 5 }]);
});

integration("预览足够就直接回答，下一轮不能复用上一次的文档引用", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true, toolNames: [] };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "点右上角的问号。" }];
  state.modelTools = [searchHelp];
  const first = await chat(question("帮助页在哪？"));
  assert.equal(first.events.at(-1).event, "done");
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, reasoningModel]);
  assert.match(state.models.at(-1).messages.at(-1).content, /点右上角的问号/);
  state.modelTools = [{ name: "read_knowledge", parameters: { ref: helpPage.ref } }];
  const next = await chat(question("继续", first.events.at(-1).data.conversationId));
  assert.equal(next.events.at(-1).event, "done");
  assert.match(state.models.at(-1).messages.at(-1).content, /请先使用 search_knowledge/);
  assert.doesNotMatch(JSON.stringify(state.models.at(-1)), /点右上角的问号/);
  assert.deepEqual(state.reads, []);
});

integration("续读时文档已停用，移除旧预览、已读正文和旧授权，允许重新搜索", async ({ chat, state, pool }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "预览内容", nextOffset: 4 }];
  state.page = { ...helpPage, offset: 4, excerpt: "已读内容", nextOffset: 8 };
  state.readErrors = [null, { status: 404, code: "knowledge_not_found" }];
  const read = { name: "read_knowledge", parameters: { ref: helpPage.ref, offset: 4 } };
  state.modelTools = (messages, round) => {
    if (!round) return searchHelp;
    if (round === 1 || round === 3) return read;
    if (round === 2) return { ...read, parameters: { ref: helpPage.ref, offset: 8 } };
    if (round === 4) {
      state.knowledge[tenant] = [];
      return { name: "search_knowledge", parameters: { query: "帮助中心" } };
    }
  };
  state.answerText = "暂时无法确认该规则。";
  const reply = await chat(question("查一下帮助页"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.equal(state.reads.length, 2);
  assert.equal(state.reads[0].limit, 1200);
  assert.match(state.models[3].messages.at(-1).content, /已读内容/);
  assert.match(state.models[4].messages.at(-1).content, /knowledge_not_found/);
  assert.doesNotMatch(JSON.stringify(state.models.slice(4)), /预览内容|已读内容/);
  assert.match(state.models[5].messages.at(-1).content, /请先使用 search_knowledge/);
  assert.equal(state.searches[1].query, "帮助中心");
  assert.equal(deltaText(reply), state.answerText);
  const [[row]] = await pool.query("SELECT response_payload FROM xme_agent_turn");
  assert.deepEqual(row.response_payload.knowledgeRefs, []);
});

integration("搜索参数被 CRM 拒绝后可换关键词继续，无需重新过守卫", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.invalidQuery = "原关键词";
  state.modelTools = [{ ...searchHelp, parameters: { query: state.invalidQuery } }, searchHelp];
  const reply = await chat(question("查询帮助"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.match(state.models[2].messages.at(-1).content, /invalid_request/);
  assert.deepEqual(state.searches.map(({ query }) => query), [state.invalidQuery, "帮助页"]);
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, reasoningModel, reasoningModel]);
});

integration("业务参数错误可纠正，授权、路由和上游故障仍终止", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "目录", nextOffset: 2 }];
  const read = { name: "read_knowledge", parameters: { ref: helpPage.ref, offset: 2 } };
  state.readErrors = [{ status: 400, code: "invalid_request" }];
  state.page = { ...helpPage, offset: 2, excerpt: "正文" };
  state.modelTools = [searchHelp, { ...read, parameters: { ...read.parameters, offset: 3000000000 } }, read];
  assert.equal((await chat(question("查看正文"))).events.at(-1).event, "done");
  assert.match(state.models[3].messages.at(-1).content, /invalid_request/);
  assert.match(state.models.at(-1).messages.at(-1).content, /正文/);
  for (const status of [401, 403, 404, 503]) {
    state.readErrors = [{ status, code: "unknown" }];
    state.modelTools = [{ ...searchHelp, preamble: "请稍等。" }, read];
    const reply = await chat(question("确认规则"));
    assert.equal(reply.events.at(-1).event, "error");
    assert.equal(reply.events.at(-1).data.code, status === 403 ? "crm_access_denied" : "knowledge_unavailable");
  }
});

integration("无命中保留会话，预览足够时不记为精读", async ({ chat, state, pool }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.modelTools = [searchHelp];
  state.answerText = "未找到指南，请补充页面名称。";
  const first = await chat(question("怎么打开我的指南？"));
  state.modelTools = [];
  await chat(question("就是帮助页", first.events.at(-1).data.conversationId));
  assert.match(JSON.stringify(state.models.at(-1).messages), /未找到指南，请补充页面名称/);
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "预览即可回答" }];
  state.modelTools = [searchHelp];
  const reply = await chat(question("帮助页在哪？"));
  const [[row]] = await pool.execute("SELECT response_payload FROM xme_agent_turn WHERE request_id = ?", [reply.events.at(-1).data.requestId]);
  assert.deepEqual(row.response_payload.knowledgeRefs, []);
  assert.equal(state.reads.length, 0);
});

integration("钱包查询穿插纯知识轮后仍从当前授权重新选择同一钱包", async ({ chat, state, restart }) => {
  state.modelTools = [listWallets];
  const first = await chat(question("查美元钱包余额"));
  const { conversationId } = first.events.at(-1).data;
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "专属手续费规则" }];
  state.modelTools = [searchHelp];
  assert.equal((await chat(question("手续费规则呢？", conversationId))).events.at(-1).event, "done");
  await restart();
  state.wallets = [{ id: "other", currency: "USD", balance: "3.00" }, { id: "wallet-1", currency: "USD", balance: "9.00" }];
  state.modelTools = [listWallets];
  await chat(question("刚才那个钱包呢？", conversationId));
  assert.doesNotMatch(JSON.stringify(state.models.at(-2).messages), /专属手续费规则|1250\.00|wallet-1/);
  const rows = JSON.parse(state.models.at(-1).messages.at(-1).content);
  assert.deepEqual(rows.filter((row) => row.previousSelection).map((row) => row.id), ["wallet-1"]);
});

integration("工具前过渡文字只下发一次，知识和私有查询的流、重放、历史一致", async ({ chat, state, get }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "预览" }];
  for (const tool of [searchHelp, listWallets]) {
    state.modelTools = [{ ...tool, preamble: "我先查询。\n" }];
    state.answerText = "最终答复。";
    const input = question("请查询");
    const first = await chat(input);
    const { conversationId } = first.events.at(-1).data;
    const expected = "我先查询。\n最终答复。";
    assert.equal(deltaText(first), expected);
    assert.equal(deltaText(await chat(input)), expected);
    const history = await (await get(`/internal/agent/conversations/${conversationId}/messages`)).json();
    assert.equal(history.items.at(-1).text, expected);
  }
});

integration("主模型先搜索再按需续读，片段只出现在当轮工具结果中", async ({ chat, state, pool }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "甲租户内部渠道", nextOffset: 7 },
    { ...helpPage, ref: "knowledge:2", excerpt: "另一个候选" }];
  state.page = { ...helpPage, offset: 7, excerpt: "蓝鲸入口" };
  state.modelTools = (messages, round) => {
    if (!round) return searchHelp;
    if (round === 1) {
      const [hit] = JSON.parse(messages.at(-1).content);
      return { name: "read_knowledge", parameters: { ref: hit.ref, offset: hit.nextOffset, limit: 1200 } };
    }
  };
  state.answerText = "甲租户使用蓝鲸入口。";
  const first = await chat(question("如何打开帮助页？"));
  assert.equal(first.events.at(-1).event, "done");
  assert.deepEqual(state.searches, [{ tenantCode: tenant, customerId: customer, query: "帮助页", limit: 5 }]);
  assert.deepEqual(state.reads, [{ tenantCode: tenant, customerId: customer, ref: helpPage.ref, offset: 7, limit: 1200 }]);
  assert.deepEqual(state.clientToolCalls, []);
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, reasoningModel, reasoningModel]);
  for (const body of state.models.slice(1)) {
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.max_completion_tokens, undefined);
  }
  assert.doesNotMatch(JSON.stringify(state.models.slice(0, 2)), /甲租户内部渠道|蓝鲸入口/);
  assert.doesNotMatch(JSON.stringify(state.models[2]), /蓝鲸入口/);
  const results = state.models.at(-1).messages.filter(({ role }) => role === "tool");
  assert.deepEqual(results.map(({ content }) => JSON.parse(content)), [state.knowledge[tenant], state.page]);
  const [snapshot] = await pool.query("SELECT entries FROM xme_agent_pi_session");
  assert.equal(snapshot.length, 1);
  assert.doesNotMatch(JSON.stringify(snapshot[0].entries), /甲租户内部渠道|蓝鲸入口|如何打开帮助页|knowledge:1/);
  const [rows] = await pool.execute("SELECT response_payload FROM xme_agent_turn WHERE request_id = ?", [first.events.at(-1).data.requestId]);
  assert.deepEqual(rows[0].response_payload.knowledgeRefs, [helpPage.ref]);
  assert.match(rows[0].response_payload.text, /蓝鲸入口/);

  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: false };
  state.answerText = "请查看您的帮助页。";
  const next = await chat(question("还能怎样打开？", first.events.at(-1).data.conversationId));
  assert.equal(next.events.at(-1).event, "done");
  assert.deepEqual(guardInput(state.models.at(-2)), { current: "还能怎样打开？" });
  assert.doesNotMatch(JSON.stringify(state.models.at(-1)), /甲租户内部渠道|蓝鲸入口|search_knowledge|read_knowledge/);
  assert.equal(state.searches.length, 1);

  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.modelTools = [searchHelp];
  state.knowledge["sandbox-b"] = [{ ...helpPage, title: "乙帮助页", excerpt: "乙租户使用银鲤入口" }];
  const spoofed = await chat(question("如何打开帮助页？"), { "X-Tenant-Code": "sandbox-b", "X-Customer-Id": "other-customer" });
  assert.equal(spoofed.events.at(-1).event, "done");
  assert.deepEqual(state.searches[1], { tenantCode: tenant, customerId: "other-customer", query: "帮助页", limit: 5 });
  assert.match(promptMessages(state, "reasoning").at(-1), /甲租户内部渠道/);
  assert.doesNotMatch(promptMessages(state, "reasoning").at(-1), /银鲤入口/);
  assert.equal(state.reads.length, 1);
});

integration("租户和平台任一关闭余额工具时主模型均无法调用", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, toolNames: [] };
  for (const [message, tool] of [["查尾号 2048 的交易账户余额", listAccounts], ["查询我的钱包余额", listWallets]]) {
    state.modelTools = [tool];
    const reply = await chat(question(message));
    assert.equal(reply.events.at(-1).event, "done");
    assert.equal(state.models.at(-1).tools?.length ?? 0, 0);
  }
  state.tenantSettings[tenant] = { ...crmSettings, toolNames: ["get_trading_accounts", "unknown_tool"] };
  state.platformSettings[tenant] = { ...settings, toolNames: [] };
  state.modelTools = [listAccounts];
  const disabled = await chat(question("查尾号 2048 的交易账户余额"));
  assert.equal(disabled.events.at(-1).event, "done");
  assert.equal(state.models.at(-1).tools?.length ?? 0, 0);
  assert.equal(state.lookups.length, 0);
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel, guardModel, reasoningModel, guardModel, reasoningModel]);

  state.platformSettings[tenant] = { ...settings, toolNames: ["get_trading_accounts", "unknown_tool"] };
  const enabled = await chat(question("解释尾号 2048 的交易账户余额"));
  assert.equal(enabled.events.at(-1).event, "done");
  assert.deepEqual(state.models.at(-1).tools.map(({ function: { name } }) => name), ["get_trading_accounts"]);
  assert(state.lookups.length > 0);
});

integration("默认只注册 Client 八项工具，以当前客户执行并在重放前复验", async ({ chat, state, get }) => {
  state.modelTools = [{ name: "get_fund_flows", parameters: { type: "wallet", walletId: "wallet-test", pageNum: 1 } }];
  const input = question("查询钱包流水");
  const reply = await chat(input);
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(state.models[1].tools.map(({ function: definition }) => definition.name), expectedTools);
  const { conversationId } = reply.events.at(-1).data;
  assert.deepEqual(state.clientToolCalls, [{
    tool: "get_fund_flows", parameters: { type: "wallet", walletId: "wallet-test", pageNum: "1" }, customer,
  }]);
  assert.equal(state.accessReads, 1);
  state.hideFlow = true;
  assert.equal((await chat(input)).status, 403);
  const history = await (await get(`/internal/agent/conversations/${conversationId}/messages`)).json();
  assert.equal(history.items.at(-1).code, "account_access_denied");
});

integration("工具关闭时，余额概念问题仍走普通问答", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, toolNames: [] };
  for (const message of ["对比余额与点差的定义", "什么是余额？"]) {
    const reply = await chat(question(message));
    assert.equal(reply.events.at(-1).event, "done");
    assert.equal(reply.events.find(({ event }) => event === "delta").data.text, "这是只读查询说明。");
    assert.equal(state.models.at(-1).tools?.length ?? 0, 0);
  }
  assert.equal(state.lookups.length, 0);
});

integration("守卫拦截时跳过知识检索，检索失败时停止推理", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.modelTools = [searchHelp];
  state.guardReply = '{"verdict":"BLOCK"}';
  assert.equal((await chat(question("这个要求会被拒绝"))).events.at(-1).event, "blocked");
  assert.equal(state.searches.length, 0);

  state.guardReply = '{"verdict":"ALLOW"}';
  state.knowledgeUnavailable = true;
  const failed = await chat(question("查找帮助手册"));
  assert.equal(failed.events.at(-1).data.code, "knowledge_unavailable");
  assert.equal(state.searches.length, 1);
  assert.equal(state.models.filter(m => m.response_format).length, 2);
  assert.equal(state.models.at(-1).response_format, undefined);
});

integration("知识轮保存安全压缩摘要，下一轮复用摘要", async ({ chat, pool, state, runtime }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.modelTools = [searchHelp];
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "首轮文档原文" }];
  state.answerText = "上一轮给客户展示的青松入口";
  const first = await chat(question("如何进入帮助页？"));
  assert.equal(first.events.at(-1).event, "done");
  const { conversationId, requestId } = first.events.at(-1).data;
  await seedLongSession(pool, conversationId, (await runtime.store.piSession(conversationId)).at(-1));
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "本轮引用：红松入口" }];
  state.answerText = "当轮答案引用红松入口";
  const followUp = await chat(question("接着解释入口", conversationId));
  assert.equal(followUp.events.at(-1).event, "done");
  const summaries = state.models.filter(isSummaryRequest);
  assert(summaries.length > 0);
  assert.doesNotMatch(JSON.stringify(summaries), /红松入口|青松入口|首轮文档原文|如何进入帮助页|<cwd>/);
  assert(!JSON.stringify(summaries).includes(requestId));
  assert.match(JSON.stringify(state.models.at(-1).messages), /青松入口/);
  assert.match(JSON.stringify(state.models.at(-1).messages), /红松入口/);
  assert.doesNotMatch(JSON.stringify(state.models.at(-1).messages), /首轮文档原文/);
  const [saved] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert(saved[0].entries.some(({ type }) => type === "compaction"));
  assertConversationOnly(saved[0].entries);
  assert.doesNotMatch(JSON.stringify(saved[0].entries), /红松入口|青松入口|接着解释入口|第 0 轮页面导航问题/);

  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: false };
  state.answerText = "请查看帮助页";
  assert.equal((await chat(question("继续上次的说明", conversationId))).events.at(-1).event, "done");
  assert.equal(state.models.filter(isSummaryRequest).length, summaries.length);
  assert.doesNotMatch(JSON.stringify(state.models.at(-1).messages), /红松入口|青松入口|如何进入帮助页|接着解释入口/);
});


integration("回执提交后自动上报，只在补扫时包含未结束的调用", async ({ state, runtime }) => {
  const { store, upstreams } = runtime;
  const stop = startUsageReporting(store, upstreams);
  try {
    const info = { requestId: randomUUID(), periodId: "current", stage: "reasoning", modelId: reasoningModel };
    const id = randomUUID();
    await store.newAttempt({ ...info, id });
    await store.newAttempt({ ...info, id: randomUUID() });
    await store.recordReceipt(id, { outcome: "completed", inputTokens: 12, outputTokens: 6, amountUsd: "0.001" });
    for (let i = 0; i < 100 && (await store.usageEvents(false)).length; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.deepEqual(state.usageEvents.map(e => [e.eventId, e.outcome]), [[id, "success"]]);
    assert.deepEqual((await store.usageEvents()).map(e => e.outcome), ["pending"]);
  } finally {
    stop();
  }
});

integration("流水包含完整回执，提前写入 generation ID 未完成时仍可回复", async ({ state, runtime, chat }) => {
  runtime.store.recordGeneration = () => new Promise(() => {});
  state.answerUsage = { inputTokens: 100, outputTokens: 50, cacheReadTokens: 80, cacheWriteTokens: 0, reasoningTokens: 13 };
  const result = await chat(question("怎么查看帮助？"));
  assert.equal(result.status, 200);
  assert.equal(result.events.at(-1).event, "done");
  assert.deepEqual(state.usageEvents, []);
  const { store, upstreams } = runtime;
  const count = await reportUsage(store, upstreams);
  assert.ok(count > 0);
  assert.equal(count, state.models.length);
  assert.equal(state.usageEvents.length, count);
  for (const e of state.usageEvents) {
    assert.equal(e.outcome, "success");
    assert.equal(e.requestId, result.events.at(-1).data.requestId);
    assert.ok(e.generationId);
    assert.ok(e.revision > 1);
    assert.ok(Number.isSafeInteger(e.occurredAt));
    assert.ok(Math.abs(e.occurredAt - Date.now()) < 60_000);
    assert.ok(Number.isSafeInteger(e.latencyMs));
    assert.ok(e.latencyMs >= 0);
    assert.ok(e.inputTokens > 0);
  }
  const reasoning = state.usageEvents.find(({ stage }) => stage === "reasoning");
  assert.equal(reasoning.inputTokens, 100);
  assert.equal(reasoning.outputTokens, 50);
  assert.equal(reasoning.cacheReadTokens, 80);
  assert.equal(reasoning.cacheWriteTokens, 0);
  assert.equal(reasoning.reasoningTokens, 13);
  assert.match(reasoning.amountUsd, /^0\.0010*$/);
  assert.equal(await reportUsage(store, upstreams), 0);
});


integration("上游 503 未给用量时保留未知，真实回执中的零仍是零", async ({ state, runtime, chat }) => {
  state.routerFailure = "503";
  const result = await chat(question("你好"));
  assert.equal(result.events.at(-1).data.code, "model_unavailable");
  state.routerFailure = null;
  state.answerUsage = { inputTokens: 0, outputTokens: 0 };
  assert.equal((await chat(question("如何查看帮助？"))).events.at(-1).event, "done");
  await reportUsage(runtime.store, runtime.upstreams);
  const failed = state.usageEvents.find(e => e.outcome === "failed");
  assert.ok(failed);
  assert.equal(failed.inputTokens, null);
  assert.equal(failed.outputTokens, null);
  assert.equal(failed.cacheReadTokens, null);
  assert.equal(failed.reasoningTokens, null);
  const success = state.usageEvents.find(e => e.stage === "reasoning" && e.dimension === reasoningModel && e.outcome === "success");
  assert.equal(success.inputTokens, 0);
  assert.equal(success.outputTokens, 0);
});

integration("预检索只使用当轮问题，追问由模型结合历史问答理解", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.preview = [{ ...helpPage, excerpt: "仅本次提供的资料" }];
  const input = "如何领取周年礼券？";
  const first = await chat(question(input));
  const { conversationId } = first.events.at(-1).data;
  assert.deepEqual(state.preflight, { query: input });
  assert.match(JSON.stringify(state.models.at(-1).messages), /仅本次提供的资料/);
  state.preview = [];
  await chat(question("有时效限制吗？", conversationId));
  assert.deepEqual(state.preflight, { query: "有时效限制吗？" });
  const messages = JSON.stringify(state.models.at(-1).messages);
  assert.match(messages, /如何领取周年礼券/);
  assert.doesNotMatch(messages, /仅本次提供的资料/);
});

integration("包含私有标识的混合问题跳过预取，模型仍可查询本人记录和知识库", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.modelTools = [{ name: "get_fund_audit_records", parameters: { type: "withdraw" } }, searchHelp];
  const reply = await chat(question("帮我查订单 123，同时说明出金审核进度在哪里看"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.equal(state.preflight, undefined);
  assert.equal(state.clientToolCalls[0].tool, "get_fund_audit_records");
  assert.equal(state.searches.length, 1);
});

integration("出金自查本地预取，完整章节直接交给主模型，知识原文不入快照", async ({ chat, state, pool }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.preview = [{ ...helpPage, excerpt: "预取专属片段。请前往审核记录中的出金审核。" }];
  state.answerText = "在审核记录中查看出金审核。";
  const reply = await chat(question("出金怎么这么慢，真让人生气！我自己在哪看审核进度？"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(state.preflight, { query: "出金怎么这么慢，真让人生气！我自己在哪看审核进度？" });
  assert.deepEqual(modelNames(state), [guardModel, reasoningModel]);
  assert.match(JSON.stringify(state.models.at(-1).messages), /预取专属片段/);
  assert.match(state.models.at(-1).messages.at(-1).content[1].text, /"source":"preflight"/);
  assert.doesNotMatch(state.models.at(-1).messages[0].content, /<standard_qa>/);
  assert.doesNotMatch(JSON.stringify(state.models[0]), /预取专属片段/);
  assert.equal(state.searches.length + state.reads.length + state.clientToolCalls.length, 0);
  assert.equal(state.accessReads, 1);
  const [[row]] = await pool.query("SELECT entries FROM xme_agent_pi_session");
  assert.doesNotMatch(JSON.stringify(row.entries), /预取专属片段/);
});

integration("语义 QA 预取保留原问和标准问题，仅本轮按标准答案转述", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  const page = { ...helpPage, source: "semantic_qa", title: "什么是Codex", excerpt: "租户的演示工作区" };
  state.preview = [page];
  const reply = await chat(question("Codex是什么？"));
  const messages = state.models.at(-1).messages;
  assert.match(messages[0].content, /<standard_qa>/);
  assert.deepEqual(JSON.parse(messages.at(-1).content[0].text), {
    source: "semantic_qa", question: "Codex是什么？", title: page.title, answer: page.excerpt, ref: page.ref, nextOffset: null,
  });
  assert.equal(state.searches.length + state.reads.length, 0);
  assert.doesNotMatch(JSON.stringify(state.models[0]), /租户的演示工作区/);
  state.preview = [];
  await chat(question("谢谢", reply.events.at(-1).data.conversationId));
  assert.doesNotMatch(JSON.stringify(state.models.at(-1)), /<standard_qa>|租户的演示工作区/);
});

integration("工具检索保留语义问答标记，普通结果不升级", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [
    { ...helpPage, source: "semantic_qa", title: "出金审核要多久", excerpt: "审核时间以页面为准。" },
    { ...helpPage, ref: "knowledge:2", excerpt: "到账说明" },
  ];
  state.modelTools = [{ name: "search_knowledge", parameters: { query: "出金审核时间" } }];
  const reply = await chat(question("提现申请要审核多长时间？"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(JSON.parse(state.models.at(-1).messages.at(-1).content), state.knowledge[tenant]);
  assert.equal(state.reads.length, 0);
});

integration("预取未命中时，按模型提炼的关键词搜索和补搜", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.modelTools = [wireSearch, searchHelp];
  const reply = await chat(question(wireQuestion));
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(state.preflight, { query: wireQuestion });
  assert.equal(state.searches[0].query, "电汇入金");
  assert.equal(state.searches.length, 2);
});

integration("预检索不可用保留工具搜索，鉴权拒绝则终止，私有查询不预取", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.previewStatus = 503;
  state.modelTools = [wireSearch];
  state.knowledge[tenant] = [{ ...helpPage, excerpt: "按银行要求汇款。" }];
  const reply = await chat(question("在哪里查看电汇入金？"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.equal(state.preflight.query, "在哪里查看电汇入金？");
  assert.equal(state.searches.length, 1);
  state.previewStatus = 403;
  const denied = await chat(question("在哪里查看电汇入金？"));
  assert.equal(denied.events.at(-1).data.code, "crm_access_denied");
  assert.equal(state.searches.length, 1);
  state.preflight = undefined;
  state.modelTools = [{ name: "get_fund_audit_records", parameters: { type: "withdraw" } }];
  await chat(question("帮我查一下我的出金审核记录"));
  assert.equal(state.preflight, undefined);
  assert.equal(state.clientToolCalls[0].tool, "get_fund_audit_records");
});

integration("模型收到普通正文及受保护提示，未经过滤的历史回复仍隐藏", async ({ state, chat, pool, get }) => {
  state.modelTools = [{ name: "get_messages_and_announcements", parameters: {} }];
  state.answerText = "平台通知为周五维护，开户通知请到站内信查看。";
  const input = question("查未读站内信");
  const reply = await chat(input);
  assert.equal(deltaText(reply), state.answerText);
  assert.match(JSON.stringify(state.models.at(-1).messages), /周五维护/);
  assert.match(JSON.stringify(state.models.at(-1).messages), /出于安全，不提供具体内容。/);
  const { conversationId, requestId } = reply.events.at(-1).data;
  const history = async () => (await (await get("/internal/agent/conversations/" + conversationId + "/messages")).json()).items.at(-1).text;
  assert.equal(await history(), state.answerText);
  assert.equal(deltaText(await chat(input)), state.answerText);
  await pool.execute(`UPDATE xme_agent_turn SET response_payload = JSON_SET(
    JSON_REMOVE(response_payload, '$.references[0].inboxFiltered'), '$.text', 'private-old-password') WHERE request_id = ?`, [requestId]);
  const hidden = await history();
  assert.match(hidden, /已隐藏/);
  assert.equal(deltaText(await chat(input)), hidden);
  assert.doesNotMatch(hidden, /private-old-password/);
});
