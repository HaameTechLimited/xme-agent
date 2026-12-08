import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { createPool } from "mysql2/promise";
import { createHttpServer } from "../src/http.js";
import { createOpenRouter, reconcileAttempts } from "../src/models.js";
import { AgentStore } from "../src/store.js";
import { createTurnService } from "../src/turn.js";
import { createUpstreams } from "../src/upstreams.js";

const databaseUrl = process.env.XME_TEST_DATABASE_URL;
assert.ok(databaseUrl, "Set XME_TEST_DATABASE_URL to a dedicated xme_agent_test database");
const settings = {
  enabled: true, version: "1", guardModel: "test/guard", reasoningModels: ["test/reasoning", "test/fallback"],
  guardRules: "", systemPrompt: "", limits: { perMinute: 30, perDay: 100 },
};
const tenant = "sandbox-a";
const customer = "test-customer";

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

function stream(response, id, model, delta, { tools = false, cost = 0.001, truncated = false } = {}) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const push = (choices, usage) => response.write(`data: ${JSON.stringify({
    id, model, object: "chat.completion.chunk", choices, usage,
  })}\n\n`);
  push([{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }]);
  if (truncated) return response.end("data: broken-json\n\n");
  push([{ index: 0, delta: {}, finish_reason: tools ? "tool_calls" : "stop" }]);
  push([], { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost, is_byok: false });
  response.end("data: [DONE]\n\n");
}

function events(text) {
  return text.split("\n\n").flatMap((frame) => {
    const match = frame.match(/^event: ([^\n]+)\ndata: (.+)$/);
    return match ? [{ event: match[1], data: JSON.parse(match[2]) }] : [];
  });
}

async function fixture(t) {
  assert.equal(new URL(databaseUrl).pathname, "/xme_agent_test", "Requires a dedicated xme_agent_test database");
  const pool = createPool({ uri: databaseUrl, multipleStatements: true, connectionLimit: 8 });
  const ddl = await readFile(new URL("../sql/001-initial.sql", import.meta.url), "utf8");
  await pool.query(ddl);
  for (const table of ["xme_agent_model_attempt", "xme_agent_turn", "xme_agent_conversation", "xme_agent_rate"]) {
    await pool.query(`DELETE FROM ${table}`);
  }
  const state = {
    models: [], lookups: [], charges: new Map(), chargeCalls: [], available: 10, removeAfterFirstLookup: false,
    routerFailure: null, guardVerdict: "ALLOW", refuseCharge: false, waitOnGuard: null,
  };
  const upstream = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (url.pathname.endsWith("/runtime")) return json(response, state.settings ?? settings);
      if (url.pathname.endsWith("/credit")) return json(response, { available: String(state.available), periodId: "p0" });
      if (url.pathname.endsWith("/charges")) {
        const charge = await requestJson(request);
        state.chargeCalls.push(charge.attemptId);
        assert.equal(request.headers["idempotency-key"], charge.attemptId);
        if (state.refuseCharge) return json(response, { unavailable: true }, 503);
        if (!state.charges.has(charge.attemptId)) {
          state.charges.set(charge.attemptId, charge);
          state.available -= Number(charge.amountUsd) * 100;
        }
        return json(response, { accepted: true });
      }
      if (url.pathname === "/internal/xme/access") {
        return json(response, { enabled: true, version: "1", guardRules: "", systemPrompt: "" });
      }
      if (url.pathname === "/internal/xme/balances") {
        state.lookups.push(request.headers["x-customer-id"]);
        return json(response, state.removeAfterFirstLookup && state.lookups.length > 1 ? [] : [
          { ref: "account-1", suffix: "2048", currency: "USD", balance: "1250.00", dataTime: "2026-12-08T02:00:00Z" },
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
        if (body.model === "test/reasoning" && state.routerFailure === "503") {
          return json(response, { error: { message: "unavailable", code: 503 } }, 503);
        }
        if (state.routerFailure === "stream") {
          return stream(response, generation, body.model, { content: "已输出" }, { truncated: true });
        }
        if (body.tools?.length && !body.messages.some(({ role }) => role === "tool")) {
          const call = { id: "call-0", type: "function", index: 0,
            function: { name: "get_balance_summary", arguments: '{"kind":"trading","suffix":"2048"}' } };
          return stream(response, generation, body.model, { tool_calls: [call] }, { tools: true });
        }
        return stream(response, generation, body.model, { content: "这是只读查询说明。" });
      }
      return json(response, {}, 404);
    } catch {
      return json(response, { error: "mock_assertion_failed" }, 500);
    }
  });
  const baseUrl = await listen(upstream);
  const store = new AgentStore(pool);
  const router = createOpenRouter(baseUrl + "/api/v1", "test-key");
  const upstreams = createUpstreams({ crmUrl: baseUrl, crmToken: "crm-token", saasUrl: baseUrl, saasToken: "saas-token" });
  const runtime = { store, router, upstreams };
  const server = createHttpServer({ store, gatewayToken: "gateway-test", turns: createTurnService(runtime) });
  const serviceUrl = await listen(server);
  t.after(async () => {
    await Promise.all([new Promise((resolve) => server.close(resolve)), new Promise((resolve) => upstream.close(resolve)), pool.end()]);
  });
  const headers = { Authorization: "Bearer gateway-test", "X-Tenant-Id": tenant, "X-Customer-Id": customer, "Content-Type": "application/json" };
  return {
    state, pool, runtime, headers,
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

integration("简单余额直接交付卡片，只结算守卫，重送和追问使用同一会话", async ({ chat, get, state }) => {
  const input = question("我尾号 2048 的交易账户现在有多少余额？");
  const first = await chat(input);
  assert.equal(first.status, 200);
  assert.equal(first.events.at(-1).event, "done");
  const { conversationId, requestId } = first.events.at(-1).data;
  assert.deepEqual(first.events.find(({ event }) => event === "card").data.items, [
    { suffix: "2048", currency: "USD", balance: "1250.00", dataTime: "2026-12-08T02:00:00Z" },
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
  assert.equal((await get(path, { "X-Tenant-Id": "sandbox-b" })).status, 404);
  assert.equal((await get(path, { "X-Customer-Id": "other-customer" })).status, 404);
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
  assert.deepEqual(Object.keys(balances[0]).sort(), ["balance", "currency", "dataTime", "suffix"]);
  assert(!JSON.stringify(state.models).includes("account-1"));
  assert(!JSON.stringify(state.models).includes(customer));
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
