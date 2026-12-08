import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { createPool } from "mysql2/promise";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { RequestError } from "../src/errors.js";
import { createHttpServer } from "../src/http.js";
import { createOpenRouter, reconcileAttempts } from "../src/models.js";
import { AgentStore } from "../src/store.js";
import { reportUsage } from "../src/usage.js";
import { createTurnService } from "../src/turn.js";
import { createUpstreams } from "../src/upstreams.js";

const databaseUrl = process.env.XME_TEST_DATABASE_URL;
assert.ok(databaseUrl, "Set XME_TEST_DATABASE_URL to a dedicated xme_agent_test database");
const settings = {
  enabled: true, version: "1", guardModel: "test/guard", reasoningModels: ["test/reasoning", "test/fallback"],
  guardRules: "", systemPrompt: "", limits: { perMinute: 30, perDay: 100 },
};
const crmSettings = { enabled: true, version: "1", guardRules: "", systemPrompt: "" };
const tenant = "sandbox-a";
const customer = "test-customer";
const gatewayKey = "sys.internal.xme.gateway.service-token";
const gatewaySecret = "gateway-test-1234567890-synthetic-only";
const clientKey = "sys.internal.xme.client.service-token";
const clientSecret = "client-test-1234567890-synthetic-only";
const xmeTables = ["xme_agent_pi_session", "xme_agent_model_attempt", "xme_agent_turn", "xme_agent_conversation", "xme_agent_rate"];
const expectedTools = [
  "get_wallets", "get_trading_accounts", "get_trading_details", "get_fund_audit_records",
  "get_payment_orders", "get_fund_flows", "get_messages_and_announcements", "get_user_profile",
];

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

function stream(response, id, model, delta, { tools = false, cost = 0.001, truncated = false, inputTokens = 10, outputTokens = 5 } = {}) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const push = (choices, usage) => response.write(`data: ${JSON.stringify({
    id, model, object: "chat.completion.chunk", choices, usage,
  })}\n\n`);
  push([{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }]);
  if (truncated) return response.end("data: broken-json\n\n");
  push([{ index: 0, delta: {}, finish_reason: tools ? "tool_calls" : "stop" }]);
  push([], { prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: inputTokens + outputTokens, cost, is_byok: false });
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
  const pool = createPool({ uri: databaseUrl, connectionLimit: 8 });
  await pool.execute("UPDATE sys_config SET config_value = ? WHERE config_key = ?", [gatewaySecret, gatewayKey]);
  await pool.execute("UPDATE sys_config SET config_value = ? WHERE config_key = ?", [clientSecret, clientKey]);
  for (const table of xmeTables) {
    await pool.query(`DELETE FROM ${table}`);
  }
  const state = {
    models: [], lookups: [], clientToolCalls: [], charges: new Map(), chargeCalls: [], available: 10, removeAfterFirstLookup: false,
    routerFailure: null, guardVerdict: "ALLOW", rejectChargeStage: null, waitOnGuard: null,
    tenantSettings: {}, platformSettings: {}, knowledge: {}, searches: [], saasPaths: [], usageEvents: [],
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
        return json(response, state.platformSettings[tenantCode] ?? state.settings ?? settings);
      }
      if (url.pathname.endsWith("/credit")) return json(response, { available: String(state.available), periodId: "p0" });
      if (url.pathname.endsWith("/charges")) {
        const charge = await requestJson(request);
        state.chargeCalls.push(charge.attemptId);
        assert.equal(request.headers["idempotency-key"], charge.attemptId);
        if (state.rejectChargeStage === charge.stage) return json(response, { unavailable: true }, 503);
        if (!state.charges.has(charge.attemptId)) {
          state.charges.set(charge.attemptId, charge);
          state.available -= Number(charge.amountUsd) * 100;
        }
        return json(response, { accepted: true });
      }
      if (url.pathname === "/internal/xme/access") {
        return json(response, state.tenantSettings[request.headers["x-tenant-code"]] ?? crmSettings);
      }
      if (url.pathname === "/internal/xme/knowledge/search") {
        const body = await requestJson(request);
        const tenantCode = request.headers["x-tenant-code"];
        const customerId = request.headers["x-customer-id"];
        state.searches.push({ tenantCode, customerId, ...body });
        if (state.knowledgeUnavailable) return json(response, {}, 503);
        return json(response, state.knowledge[tenantCode] ?? []);
      }
      if (url.pathname.startsWith("/internal/mcp/tools/")) {
        const tool = url.pathname.split("/").at(-1);
        assert(expectedTools.includes(tool));
        assert.equal(request.headers.authorization, `Bearer ${clientSecret}`);
        state.clientToolCalls.push({ tool, parameters: Object.fromEntries(url.searchParams), customer: request.headers["x-customer-id"] });
        state.lookups.push(request.headers["x-customer-id"]);
        if (state.denyBalances) return json(response, {}, 403);
        if (state.failWallet && tool === "get_wallets") return json(response, {}, 503);
        if (tool === "get_fund_flows") {
          return json(response, { rows: state.hideFlow ? [] : [{ id: "flow-1", amount: "25.00" }] });
        }
        if (state.removeAfterFirstLookup && state.lookups.length > 1) return json(response, []);
        if (tool === "get_wallets") return json(response, [{ id: "wallet-1", currency: "USD", balance: "1250.00" }]);
        return json(response, [
          { id: "account-1", account: "973652048", currency: "USD", balance: "1250.00" },
        ]);
      }
      if (url.pathname === "/api/v1/generation") {
        return json(response, { data: { id: url.searchParams.get("id"), total_cost: 0.035, tokens_prompt: 12, tokens_completion: 5 } });
      }
      if (url.pathname === "/api/v1/chat/completions") {
        const body = await requestJson(request);
        state.models.push(body);
        assert.equal(body.provider.allow_fallbacks, false);
        assert.equal(Object.hasOwn(body, "models"), false);
        const generation = "gen-" + state.models.length;
        if (body.model === "test/guard") {
          if (state.waitOnGuard) await state.waitOnGuard;
          return stream(response, generation, body.model, { content: state.guardVerdict }, { cost: 0.01 });
        }
        if (isSummaryRequest(body)) {
          if (state.failPrimaryCompaction && body.model === "test/reasoning") {
            return json(response, { error: { message: "unavailable", code: 503 } }, 503);
          }
          return stream(response, generation, body.model, { content: "已压缩旧对话：保留页面导航问题。" }, { cost: 0.01 });
        }
        if (body.model === "test/reasoning" && state.routerFailure === "503") {
          return json(response, { error: { message: "unavailable", code: 503 } }, 503);
        }
        if (state.routerFailure === "stream") {
          return stream(response, generation, body.model, { content: "已输出" }, { truncated: true });
        }
        const question = JSON.stringify(body.messages.findLast(({ role }) => role === "user")?.content);
        const selected = state.modelTool ?? (/解释尾号|比较交易账户/.test(question)
          ? { name: "get_trading_accounts", parameters: {} } : null);
        if (selected && body.tools?.some(({ function: definition }) => definition.name === selected.name)
            && !body.messages.some(({ role }) => role === "tool")) {
          const toolCalls = [{ id: "call-0", type: "function", index: 0,
            function: { name: selected.name, arguments: JSON.stringify(selected.parameters) } }];
          if (state.failWallet) {
            toolCalls.push({ id: "call-1", type: "function", index: 1,
              function: { name: "get_wallets", arguments: "{}" } });
          }
          return stream(response, generation, body.model, { tool_calls: toolCalls }, { tools: true });
        }
        return stream(response, generation, body.model, { content: state.answerText ?? "这是只读查询说明。" }, state.answerUsage);
      }
      return json(response, {}, 404);
    } catch {
      return json(response, { error: "mock_assertion_failed" }, 500);
    }
  });
  const baseUrl = await listen(upstream);
  const store = new AgentStore(pool);
  const router = createOpenRouter(baseUrl + "/api/v1", "test-key");
  const upstreams = createUpstreams({
    saasTenantCode: tenant, crmUrl: baseUrl, crmToken: await store.clientToken(), saasUrl: baseUrl, saasToken: "saas-token",
  });
  const runtime = { store, router, upstreams };
  const newServer = async () => createHttpServer({
    store, gatewayToken: await store.gatewayToken(),
    turns: createTurnService({ ...runtime, router: createOpenRouter(baseUrl + "/api/v1", "test-key") }),
  });
  let server = await newServer();
  let serviceUrl = await listen(server);
  t.after(async () => {
    await Promise.all([new Promise((resolve) => server.close(resolve)), new Promise((resolve) => upstream.close(resolve)), pool.end()]);
  });
  const headers = { Authorization: `Bearer ${gatewaySecret}`, "X-Customer-Id": customer, "Content-Type": "application/json" };
  return {
    state, pool, runtime, headers,
    async restart() {
      await new Promise((resolve) => server.close(resolve));
      server = await newServer();
      serviceUrl = await listen(server);
    },
    get: (path, override = {}) => fetch(serviceUrl + path, { headers: { ...headers, ...override } }),
    async chat(input, override = {}) {
      const response = await fetch(serviceUrl + "/internal/agent/chat", {
        method: "POST", headers: { ...headers, ...override }, body: JSON.stringify(input),
      });
      return { status: response.status, events: events(await response.text()) };
    },
  };
}

const question = (message, conversationId) => ({ clientMessageId: randomUUID(), message, conversationId });
const modelNames = (state) => state.models.map(({ model }) => model);
const integration = (name, run) => test(name, async (t) => run(await fixture(t)));

integration("前台网关密钥从租户库读取，重启后使用轮换值", async ({ get, pool, runtime, restart }) => {
  const path = "/internal/agent/conversations";
  assert.equal((await get(path)).status, 200);
  await pool.execute("UPDATE sys_config SET config_value = '' WHERE config_key = ?", [gatewayKey]);
  await pool.execute(`
    INSERT IGNORE INTO sys_config (config_key, config_value) VALUES ('sys.internal.agent.service-token', ?)
  `, [gatewaySecret]);
  await assert.rejects(runtime.store.gatewayToken(), { code: "gateway_token_unconfigured" });
  const next = "next-gateway-test-1234567890-synthetic-only";
  await pool.execute("UPDATE sys_config SET config_value = ? WHERE config_key = ?", [next, gatewayKey]);
  await restart();
  assert.equal((await get(path)).status, 401);
  assert.equal((await get(path, { Authorization: `Bearer ${next}` })).status, 200);
});

integration("CRM Client 读取独立配置键，网关密钥不能作为缺省值", async ({ pool, runtime, chat, state }) => {
  await pool.execute("UPDATE sys_config SET config_value = '' WHERE config_key = ?", [clientKey]);
  await assert.rejects(runtime.store.clientToken(), { code: "crm_adapter_token_unconfigured" });
  await pool.execute("UPDATE sys_config SET config_value = ? WHERE config_key = ?", [clientSecret, clientKey]);
  const reply = await chat(question("我尾号 2048 的交易账户现在有多少余额？"));
  assert.equal(reply.events.at(-1).event, "done");
  assert(state.clientToolCalls.some(({ tool }) => tool === "get_trading_accounts"));
});

async function assertSchema(db) {
  const [[schema]] = await db.query(`
    SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation
    FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = DATABASE()
  `);
  assert.deepEqual(schema, { charset: "utf8mb3", collation: "utf8mb3_general_ci" });
  const [tables] = await db.query(`
    SELECT TABLE_COLLATION AS collation FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)
  `, [xmeTables]);
  assert.equal(tables.length, xmeTables.length);
  assert(tables.every(({ collation }) => collation === "utf8mb3_general_ci"));
  const [primaryKeys] = await db.query(`
    SELECT COLUMN_TYPE AS type, EXTRA AS extra FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) AND COLUMN_NAME = 'id' AND COLUMN_KEY = 'PRI'
  `, [xmeTables]);
  assert.equal(primaryKeys.length, tables.length);
  assert(primaryKeys.every(({ type, extra }) => type === "bigint unsigned" && extra === "auto_increment"));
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
  assert.equal(conversations.find(({ id }) => id === conversationId).title, message);
  const history = await (await get(`/internal/agent/conversations/${conversationId}/messages`)).json();
  assert.equal(history[0].text, message);
});


integration("简单余额直接交付卡片，只结算守卫，重送和追问使用同一会话", async ({ chat, get, state }) => {
  const input = question("我尾号 2048 的交易账户现在有多少余额？");
  const first = await chat(input);
  assert.equal(first.status, 200);
  assert.equal(first.events.at(-1).event, "done");
  const { conversationId, requestId } = first.events.at(-1).data;
  assert.deepEqual(first.events.find(({ event }) => event === "card").data.items, [
    { suffix: "2048", currency: "USD", balance: "1250.00", dataTime: null },
  ]);
  assert.equal((await chat(input)).events.at(-1).data.requestId, requestId);
  assert.deepEqual(modelNames(state), ["test/guard"]);
  assert.equal(state.charges.size, 1);
  assert.equal([...state.charges.values()][0].amountUsd, "0.01");

  const followUp = await chat(question("这个账户现在有多少余额？", conversationId));
  assert.equal(followUp.events.at(-1).event, "done");
  assert.equal(modelNames(state).length, 2);
  assert(state.lookups.every((id) => id === customer));
  const path = `/internal/agent/conversations/${conversationId}/messages`;
  assert.equal((await (await get(path)).json()).length, 4);
  assert.equal((await get(path, { "X-Customer-Id": "other-customer" })).status, 404);
  assert.equal((await get(path, { "X-Customer-Id": customer.toUpperCase() })).status, 404);
  assert.equal((await get(path, { Authorization: "Bearer wrong" })).status, 401);
  assert.equal((await chat({ ...input, message: "different" })).status, 409);
});

integration("守卫结果无法识别时终止，保留账单且无业务查询", async ({ chat, state }) => {
  state.guardVerdict = "MAYBE";
  const reply = await chat(question("查尾号 2048 的账户余额"));
  assert.equal(reply.events.at(-1).data.code, "guard_unavailable");
  assert.equal(state.lookups.length, 0);
  assert.deepEqual(modelNames(state), ["test/guard"]);
  assert.equal(state.charges.size, 1);
});

integration("守卫花完 Credit 时不请求推理", async ({ chat, state }) => {
  state.available = 1;
  const reply = await chat(question("什么是隔夜利息？"));
  assert.equal(reply.events.at(-1).data.code, "credit_exhausted");
  assert.deepEqual(modelNames(state), ["test/guard"]);
});

integration("每次失败和切换各记一笔，5xx 后仅 XME 控制下一个模型", async ({ chat, state, pool }) => {
  state.routerFailure = "503";
  const reply = await chat(question("如何查看交易时间？"));
  assert.equal(reply.events.at(-1).event, "done");
  assert(reply.events.some(({ event }) => event === "delta"));
  assert.deepEqual(modelNames(state), ["test/guard", "test/reasoning", "test/fallback"]);
  const [ledger] = await pool.query("SELECT stage, model_id, outcome FROM xme_agent_model_attempt ORDER BY created_at");
  assert.deepEqual(ledger.map(({ outcome }) => outcome), ["completed", "failed", "completed"]);
});

integration("Pi 工具仅收到本轮必要字段，工具续跑仍受 Credit 控制", async ({ chat, state }) => {
  const reply = await chat(question("解释尾号 2048 的交易账户余额"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(modelNames(state), ["test/guard", "test/reasoning", "test/reasoning"]);
  const toolContext = state.models[2].messages.find(({ role }) => role === "tool").content;
  const balances = JSON.parse(toolContext);
  assert.deepEqual(balances, [{ id: "account-1", account: "***2048", currency: "USD", balance: "1250.00" }]);
  assert(!JSON.stringify(state.models).includes("973652048"));
  assert(!JSON.stringify(state.models).includes(customer));
});

integration("工具前切换到备选模型后，同轮续跑沿用备选，下一轮从首选开始", async ({ chat, state }) => {
  state.routerFailure = "503";
  const reply = await chat(question("解释尾号 2048 的交易账户余额"));
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(modelNames(state), ["test/guard", "test/reasoning", "test/fallback", "test/fallback"]);
  state.routerFailure = null;
  assert.equal((await chat(question("如何打开帮助页？", reply.events.at(-1).data.conversationId))).events.at(-1).event, "done");
  assert.deepEqual(modelNames(state).slice(4), ["test/guard", "test/reasoning"]);
});

integration("保留模型流和余额工具的业务错误码", async ({ chat, state, runtime }) => {
  const credit = runtime.upstreams.credit;
  runtime.upstreams.credit = async (signal) => {
    if (state.charges.size === 1) throw new RequestError(429, "credit_window_unavailable");
    return credit(signal);
  };
  const denied = await chat(question("如何打开帮助页？"));
  assert.equal(denied.events.at(-1).data.code, "credit_window_unavailable");
  runtime.upstreams.credit = credit;

  state.denyBalances = true;
  const reply = await chat(question("解释尾号 2048 的交易账户余额"));
  assert.equal(reply.events.at(-1).data.code, "crm_access_denied");
});

integration("查询途中撤权时不交付卡片", async ({ chat, state }) => {
  state.removeAfterFirstLookup = true;
  const reply = await chat(question("查尾号 2048 的交易账户余额"));
  assert.equal(reply.events.at(-1).data.code, "account_access_denied");
  assert(!reply.events.some(({ event }) => event === "card"));
});

integration("模型输出后中断时保留部分内容，补回费用只扣一次", async ({ chat, state, pool, runtime }) => {
  state.routerFailure = "stream";
  const reply = await chat(question("如何查询说好的订单？"));
  assert.equal(reply.events.at(-1).event, "interrupted");
  assert.equal(reply.events.find(({ event }) => event === "delta").data.text, "已输出");
  assert.deepEqual(modelNames(state), ["test/guard", "test/reasoning"]);
  await pool.query("UPDATE xme_agent_model_attempt SET created_at = TIMESTAMPADD(SECOND, -150, UTC_TIMESTAMP()) WHERE stage = 'reasoning'");
  const reportError = () => assert.fail("reconciliation failed");
  await reconcileAttempts({ ...runtime, reportError });
  await reconcileAttempts({ ...runtime, reportError });
  assert.equal(state.charges.size, 2);
  assert.equal(state.chargeCalls.length, 2);
  assert([...state.charges.values()].some(({ generationId, amountUsd }) => generationId === "gen-2" && amountUsd === "0.035"));
});

integration("并行重送只启动一轮守卫", async ({ chat, state }) => {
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
  assert.deepEqual(modelNames(state), ["test/guard"]);
});

integration("营业开关和用户频控在模型前执行", async ({ chat, state }) => {
  state.settings = { ...settings, enabled: false };
  assert.equal((await chat(question("查询余额"))).status, 403);
  assert.equal(state.models.length, 0);
  state.settings = { ...settings, limits: { perMinute: 1, perDay: 5 } };
  assert.equal((await chat(question("查询余额"))).events.at(-1).event, "done");
  assert.equal((await chat(question("查询余额"))).status, 429);
  assert.deepEqual(modelNames(state), ["test/guard"]);
});

integration("重启后恢复当前会话的 Pi 快照，新会话从当前问题开始", async ({ chat, get, pool, restart, state }) => {
  assert.equal((await get("/readyz")).status, 200);
  const initial = await chat(question("页面入口在哪里？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  const [snapshots] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert.equal(snapshots.length, 1);
  assert.match(JSON.stringify(snapshots[0].entries), /页面入口在哪里/);

  await restart();
  assert.equal((await chat(question("同一个页面怎么返回？", conversationId))).events.at(-1).event, "done");
  assert.match(JSON.stringify(state.models.at(-1).messages), /页面入口在哪里/);
  assert.equal((await chat(question("开启一个无关的新会话"))).events.at(-1).event, "done");
  assert.doesNotMatch(JSON.stringify(state.models.at(-1).messages), /页面入口在哪里/);
});

async function seedLongSession(pool, conversationId) {
  const session = SessionManager.inMemory();
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  for (let index = 0; index < 10; index += 1) {
    session.appendMessage({ role: "user", content: `第 ${index} 轮页面导航问题 ${"历史页面入口 ".repeat(700)}`, timestamp: index });
    session.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: `第 ${index} 轮回答 ${"请查看历史说明 ".repeat(700)}` }],
      api: "openai-completions", provider: "openrouter", model: "test/reasoning", stopReason: "stop", timestamp: index,
      usage: { input: 30000, output: 3100, cacheRead: 0, cacheWrite: 0, totalTokens: 33100, cost },
    });
  }
  await pool.execute("UPDATE xme_agent_pi_session SET entries = ? WHERE conversation_id = ?",
    [JSON.stringify([session.getHeader(), ...session.getEntries()]), conversationId]);
}

integration("Pi 原生自动压缩单独结算费用，摘要写入 MySQL 并供续接", async ({ chat, state, pool, restart }) => {
  const initial = await chat(question("如何打开帮助页？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  await seedLongSession(pool, conversationId);
  const followUp = await chat(question("如何返回入口？", conversationId));
  assert.equal(followUp.events.at(-1).event, "done");
  const [entries] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert(entries[0].entries.some(({ type, summary }) => type === "compaction" && summary.includes("已压缩旧对话")));
  assert.doesNotMatch(JSON.stringify(entries[0].entries), /第 0 轮页面导航问题/);
  const [attempts] = await pool.execute("SELECT stage, charged_at AS chargedAt FROM xme_agent_model_attempt WHERE request_id = ? ORDER BY created_at",
    [followUp.events.at(-1).data.requestId]);
  const summaryRequests = state.models.filter(isSummaryRequest);
  assert(summaryRequests.length > 0);
  assert.deepEqual(attempts.map(({ stage }) => stage),
    ["guard", ...summaryRequests.map(() => "compaction"), "reasoning"]);
  assert(attempts.every(({ chargedAt }) => chargedAt));
  assert(!followUp.events.some(({ event, data }) => event === "delta" && data.text.includes("已压缩旧对话")));
  await restart();
  assert.equal((await chat(question("请补充入口的说明", conversationId))).events.at(-1).event, "done");
  assert(JSON.stringify(state.models.at(-1).messages).includes("已压缩旧对话"));
});

integration("首选模型压缩失败后回退，推理仍用原首选，轮次中断后续接已保存的摘要", async ({ chat, pool, state }) => {
  const initial = await chat(question("如何打开帮助页？"));
  const { conversationId } = initial.events.at(-1).data;
  await seedLongSession(pool, conversationId);
  state.failPrimaryCompaction = true;
  state.routerFailure = "stream";
  const reply = await chat(question("请说明后续步骤", conversationId));
  assert.equal(reply.events.at(-1).event, "interrupted");
  const summaries = state.models.filter(isSummaryRequest);
  assert.deepEqual(summaries.slice(0, 2).map(({ model }) => model), ["test/reasoning", "test/fallback"]);
  assert.equal(state.models.at(-1).model, "test/reasoning");
  const [saved] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert(saved[0].entries.some(({ type }) => type === "compaction"));
  assert.doesNotMatch(JSON.stringify(saved[0].entries), /请说明后续步骤|已输出/);

  state.routerFailure = null;
  assert.equal((await chat(question("继续说明入口", conversationId))).events.at(-1).event, "done");
  assert.equal(state.models.filter(isSummaryRequest).length, summaries.length);
});

integration("压缩耗尽 Credit 后，SDK 后续推理在发出前被拦截", async ({ chat, pool, state }) => {
  const initial = await chat(question("客户帮助页怎么打开？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  await seedLongSession(pool, conversationId);
  state.available = 2;
  const followUp = await chat(question("之后怎么办？", conversationId));
  assert.equal(followUp.events.at(-1).data.code, "credit_exhausted");
  assert.deepEqual(modelNames(state).slice(2), ["test/guard", "test/reasoning"]);
  const charges = [...state.charges.values()].slice(2);
  assert.deepEqual(charges.map(({ stage }) => stage), ["guard", "compaction"]);
});

integration("余额解释只用本轮工具数据，私有结果不进入后续 Pi 会话", async ({ chat, pool, state }) => {
  const initial = await chat(question("怎样使用帮助页？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  const [before] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  state.answerText = "当轮私有回答示例 1250.00";
  const compare = await chat(question("解释尾号 2048 的交易账户余额", conversationId));
  assert.equal(compare.events.at(-1).event, "done");
  const [after] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert(after[0].entries.length > before[0].entries.length);
  assert.doesNotMatch(JSON.stringify(after[0].entries), /1250\.00|2048|当轮私有回答示例/);
  state.answerText = "继续说明帮助页";
  assert.equal((await chat(question("再次打开帮助页", conversationId))).events.at(-1).event, "done");
  assert.doesNotMatch(JSON.stringify(state.models.at(-1).messages), /1250\.00|2048|当轮私有回答示例/);
});

integration("压缩扣减失败时，SDK 跳过压缩后也不能继续推理", async ({ chat, pool, state }) => {
  const initial = await chat(question("如何打开帮助入口？"));
  assert.equal(initial.events.at(-1).event, "done");
  const { conversationId } = initial.events.at(-1).data;
  await seedLongSession(pool, conversationId);
  state.rejectChargeStage = "compaction";
  const followUp = await chat(question("接下来如何处理？", conversationId));
  assert.equal(followUp.events.at(-1).data.code, "saas_unavailable");
  const requests = state.models.slice(2);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].model, "test/guard");
  assert(isSummaryRequest(requests[1]));
  const [ledger] = await pool.query("SELECT stage, charged_at AS chargedAt FROM xme_agent_model_attempt WHERE stage = 'compaction'");
  assert.deepEqual(ledger, [{ stage: "compaction", chargedAt: null }]);
});

integration("同一批工具有部分失败时，原有停止推理行为保持", async ({ chat, state }) => {
  state.failWallet = true;
  const reply = await chat(question("比较交易账户和钱包的余额"));
  assert.equal(reply.events.at(-1).data.code, "crm_unavailable");
  assert.deepEqual(modelNames(state), ["test/guard", "test/reasoning"]);
  assert.equal(state.lookups.length, 2);
});

function promptMessages(state, model) {
  return state.models.filter((body) => body.model === model).map(({ messages }) => JSON.stringify(messages));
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
    assert.equal(state.models[0]?.model, "test/guard");
    state.tenantSettings[tenant] = { ...crmSettings, version: "tenant-v2", systemPrompt: "租户甲新口径", guardRules: "租户甲新守卫" };
  } finally {
    releaseGuard();
  }
  const firstReply = await first;
  const last = firstReply.events.at(-1);
  assert.equal(last.event, "done");
  assert.match(promptMessages(state, "test/guard")[0], /平台守卫规约.*租户甲旧守卫/);
  assert.match(promptMessages(state, "test/reasoning")[0], /平台答复规约.*租户甲旧口径/);
  const retried = await chat(question("继续说明", last.data.conversationId));
  assert.equal(retried.events.at(-1).event, "done");
  assert.match(promptMessages(state, "test/reasoning")[1], /租户甲新口径/);
  assert.doesNotMatch(promptMessages(state, "test/reasoning")[1], /租户甲旧口径/);

  assert.equal((await chat(question("给出我的帮助入口"), { "X-Tenant-Code": "sandbox-b" })).events.at(-1).event, "done");
  assert.match(promptMessages(state, "test/reasoning")[2], /租户甲新口径/);
  assert.doesNotMatch(promptMessages(state, "test/reasoning")[2], /租户乙口径/);
  assert.deepEqual([...new Set(state.saasPaths.map((path) => path.split("/")[4]))], [tenant]);

  const [rows] = await pool.execute("SELECT response_payload FROM xme_agent_turn WHERE request_id = ?", [last.data.requestId]);
  assert.deepEqual(rows[0].response_payload.configVersions, { platform: "platform-v1", tenant: "tenant-v1" });
});

integration("租户知识只提供给当轮推理，快照以占位记录该轮", async ({ chat, state, pool }) => {
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ref: "kb-a-1", title: "甲帮助页", excerpt: "甲租户内部渠道 蓝鲸入口" }];
  state.answerText = "甲租户使用蓝鲸入口。";
  const first = await chat(question("如何打开帮助页？"));
  assert.equal(first.events.at(-1).event, "done");
  assert.deepEqual(state.searches, [{ tenantCode: tenant, customerId: customer, query: "如何打开帮助页？", limit: 5 }]);
  assert.match(promptMessages(state, "test/reasoning")[0], /甲租户内部渠道 蓝鲸入口/);
  assert.doesNotMatch(promptMessages(state, "test/guard")[0], /蓝鲸入口/);
  const [snapshot] = await pool.query("SELECT entries FROM xme_agent_pi_session");
  assert.equal(snapshot.length, 1);
  assert.doesNotMatch(JSON.stringify(snapshot[0].entries), /蓝鲸入口|如何打开帮助页/);
  const [rows] = await pool.execute("SELECT response_payload FROM xme_agent_turn WHERE request_id = ?", [first.events.at(-1).data.requestId]);
  assert.deepEqual(rows[0].response_payload.knowledgeRefs, ["kb-a-1"]);
  assert.match(rows[0].response_payload.text, /蓝鲸入口/);

  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: false };
  state.answerText = "请查看您的帮助页。";
  const next = await chat(question("还能怎样打开？", first.events.at(-1).data.conversationId));
  assert.equal(next.events.at(-1).event, "done");
  assert.doesNotMatch(promptMessages(state, "test/reasoning")[1], /蓝鲸入口/);
  assert.equal(state.searches.length, 1);

  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge["sandbox-b"] = [{ ref: "kb-b-1", title: "乙帮助页", excerpt: "乙租户使用银鲤入口" }];
  const spoofed = await chat(question("如何打开帮助页？"), { "X-Tenant-Code": "sandbox-b", "X-Customer-Id": "other-customer" });
  assert.equal(spoofed.events.at(-1).event, "done");
  assert.deepEqual(state.searches[1], { tenantCode: tenant, customerId: "other-customer", query: "如何打开帮助页？", limit: 5 });
  assert.match(promptMessages(state, "test/reasoning")[2], /蓝鲸入口/);
  assert.doesNotMatch(promptMessages(state, "test/reasoning")[2], /银鲤入口/);
});

integration("租户和平台工具开关同时约束余额直出及 Pi 工具调用", async ({ chat, state }) => {
  state.tenantSettings[tenant] = { ...crmSettings, toolNames: [] };
  for (const message of ["查尾号 2048 的交易账户余额", "查询我的钱包余额"]) {
    const reply = await chat(question(message));
    assert.equal(reply.events.at(-1).event, "done");
    assert.match(reply.events[0].data.text, /未开放/);
  }
  state.tenantSettings[tenant] = { ...crmSettings, toolNames: ["get_trading_accounts", "unknown_tool"] };
  state.platformSettings[tenant] = { ...settings, toolNames: [] };
  const disabled = await chat(question("查尾号 2048 的交易账户余额"));
  assert.match(disabled.events[0].data.text, /未开放/);
  assert.equal(state.lookups.length, 0);
  assert.deepEqual(modelNames(state), ["test/guard", "test/guard", "test/guard"]);

  state.platformSettings[tenant] = { ...settings, toolNames: ["get_trading_accounts", "unknown_tool"] };
  const enabled = await chat(question("解释尾号 2048 的交易账户余额"));
  assert.equal(enabled.events.at(-1).event, "done");
  assert.deepEqual(state.models[4].tools.map(({ function: { name } }) => name), ["get_trading_accounts"]);
  assert(state.lookups.length > 0);
});

integration("默认只注册 Client 八项工具，以当前客户执行并在重放前复验", async ({ chat, state, get }) => {
  state.modelTool = { name: "get_fund_flows", parameters: { type: "wallet", walletId: "wallet-test", pageNum: 1 } };
  const input = question("查询钱包流水");
  const reply = await chat(input);
  assert.equal(reply.events.at(-1).event, "done");
  assert.deepEqual(state.models[1].tools.map(({ function: definition }) => definition.name), expectedTools);
  const { conversationId } = reply.events.at(-1).data;
  assert.deepEqual(state.clientToolCalls, Array.from({ length: 2 }, () => ({
    tool: "get_fund_flows", parameters: { type: "wallet", walletId: "wallet-test", pageNum: "1" }, customer,
  })));
  state.hideFlow = true;
  assert.equal((await chat(input)).status, 403);
  const history = await (await get(`/internal/agent/conversations/${conversationId}/messages`)).json();
  assert.equal(history.at(-1).code, "account_access_denied");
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
  state.guardVerdict = "BLOCK";
  assert.equal((await chat(question("这个要求会被拒绝"))).events.at(-1).event, "blocked");
  assert.equal(state.searches.length, 0);

  state.guardVerdict = "ALLOW";
  state.knowledgeUnavailable = true;
  const failed = await chat(question("查找帮助手册"));
  assert.equal(failed.events.at(-1).data.code, "knowledge_unavailable");
  assert.equal(state.searches.length, 1);
  assert.deepEqual(modelNames(state), ["test/guard", "test/guard"]);
});

integration("知识轮保存安全压缩摘要，下一轮复用摘要", async ({ chat, pool, state }) => {
  const first = await chat(question("如何进入帮助页？"));
  assert.equal(first.events.at(-1).event, "done");
  const { conversationId } = first.events.at(-1).data;
  await seedLongSession(pool, conversationId);
  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: true };
  state.knowledge[tenant] = [{ ref: "kb-c-1", title: "路线", excerpt: "本轮引用：红松入口" }];
  state.answerText = "当轮答案引用红松入口";
  const followUp = await chat(question("接着解释入口", conversationId));
  assert.equal(followUp.events.at(-1).event, "done");
  const summaries = state.models.filter(isSummaryRequest);
  assert(summaries.length > 0);
  assert(summaries.every(({ messages }) => !JSON.stringify(messages).includes("红松入口")));
  assert.match(JSON.stringify(state.models.at(-1).messages), /红松入口/);
  const [saved] = await pool.execute("SELECT entries FROM xme_agent_pi_session WHERE conversation_id = ?", [conversationId]);
  assert(saved[0].entries.some(({ type }) => type === "compaction"));
  assert.doesNotMatch(JSON.stringify(saved[0].entries), /红松入口|接着解释入口|第 0 轮页面导航问题/);

  state.tenantSettings[tenant] = { ...crmSettings, knowledgeEnabled: false };
  state.answerText = "请查看帮助页";
  assert.equal((await chat(question("继续上次的说明", conversationId))).events.at(-1).event, "done");
  assert.equal(state.models.filter(isSummaryRequest).length, summaries.length);
  assert.doesNotMatch(JSON.stringify(state.models.at(-1).messages), /红松入口|接着解释入口/);
});


integration("已发出的模型调用从租户库同步用量及延迟，重复上报不产生新事件", async ({ state, runtime, chat }) => {
  const result = await chat(question("你好"));
  assert.equal(result.status, 200);
  const { store, upstreams } = runtime;
  const count = await reportUsage(store, upstreams);
  assert.ok(count > 0);
  assert.equal(count, state.models.length);
  assert.equal(state.usageEvents.length, count);
  for (const e of state.usageEvents) {
    assert.equal(e.outcome, "success");
    assert.ok(Number.isSafeInteger(e.occurredAt));
    assert.ok(Number.isSafeInteger(e.latencyMs));
    assert.ok(e.latencyMs >= 0);
    assert.ok(e.inputTokens > 0);
  }
  assert.equal(await reportUsage(store, upstreams), 0);
});


integration("上游 503 未给用量时保留未知，真实回执中的零仍是零", async ({ state, runtime, chat }) => {
  state.routerFailure = "503";
  state.answerUsage = {inputTokens: 0, outputTokens: 0};
  const result = await chat(question("你好"));
  assert.equal(result.status, 200);
  await reportUsage(runtime.store, runtime.upstreams);
  const failed = state.usageEvents.find(e => e.outcome === "failed");
  assert.ok(failed);
  assert.equal(failed.inputTokens, null);
  assert.equal(failed.outputTokens, null);
  const fallback = state.usageEvents.find(e => e.dimension === "test/fallback");
  assert.equal(fallback.inputTokens, 0);
  assert.equal(fallback.outputTokens, 0);
});
