import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createAgentPool } from "../src/runtime.js";
import { AgentStore } from "../src/store.js";
import { createTurnService } from "../src/turn.js";
import { createUpstreams } from "../src/upstreams.js";

const subject = { customerId: "history-owner" };

test("私有回复重放只读一次 CRM 开关，仍逐次验证资源归属且不请求 SaaS", async (t) => {
  const upstreams = createUpstreams({ crmClientUrl: "http://crm.test", saasUrl: "http://saas.test", crmToken: "test" });
  const previous = { result: { references: [{ tool: "get_wallets", parameters: {}, ids: ["w1"] }] } };
  const store = { existing: async () => previous, creditWatermark: async () => 1 };
  const turns = createTurnService({ store, upstreams });
  const calls = [];
  let enabled = true;
  let wallets = [{ id: "w1" }];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url.pathname);
    return Response.json(url.pathname === "/internal/xme/access" ? { enabled } : wallets);
  });
  const replay = () => turns.start(subject, { message: "钱包余额" }, new AbortController().signal);
  assert.equal((await replay()).replay, previous);
  assert.deepEqual(calls, ["/internal/xme/access", "/internal/mcp/tools/get_wallets"]);
  wallets = [];
  await assert.rejects(replay(), { code: "account_access_denied" });
  enabled = false;
  await assert.rejects(replay(), { code: "agent_disabled" });
  assert.deepEqual(calls.slice(2), ["/internal/xme/access", "/internal/mcp/tools/get_wallets", "/internal/xme/access"]);
});

test("交付先检查开关，再并发复核最多四项，复用查询仍逐条核对 ID", async (t) => {
  const upstreams = createUpstreams({ crmClientUrl: "http://crm.test", saasUrl: "http://saas.test", crmToken: "test" });
  let enabled = false;
  let active = 0;
  let peak = 0;
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    if (url.pathname === "/internal/xme/access") return Response.json({ enabled });
    const page = url.searchParams.get("pageNum");
    calls.push(page);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return Response.json({ rows: [{ id: page }] });
  });
  const refs = [1, 2, 3, 4, 5].map(pageNum => ({
    tool: "get_fund_flows", parameters: { type: "wallet", pageNum }, ids: [String(pageNum)],
  }));
  await assert.rejects(upstreams.authorizeDelivery(subject, refs), { code: "agent_disabled" });
  assert.deepEqual(calls, []);
  enabled = true;
  const duplicate = { ...refs[0], parameters: { pageNum: 1, type: "wallet" }, ids: ["hidden"] };
  await assert.rejects(upstreams.authorizeDelivery(subject, [...refs, duplicate]), { code: "account_access_denied" });
  assert.deepEqual(calls, ["1", "2", "3", "4", "5"]);
  assert.equal(peak, 4);
  assert.equal(active, 0);
});

test("同批复核失败按引用顺序返回，未通过时不再发起下一批", async t => {
  const upstreams = createUpstreams({ crmClientUrl: "http://crm.test", saasUrl: "http://saas.test", crmToken: "test" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    if (url.pathname === "/internal/xme/access") return Response.json({ enabled: true });
    const page = url.searchParams.get("pageNum");
    calls.push(page);
    if (page === "1") await new Promise(resolve => setImmediate(resolve));
    if (page === "2") return new Response(null, { status: 503 });
    return Response.json({ rows: [] });
  });
  const refs = [1, 2, 3, 4, 5].map(pageNum => ({
    tool: "get_payment_orders", parameters: { pageNum }, ids: ["revoked"],
  }));
  await assert.rejects(upstreams.authorizeDelivery(subject, refs), { code: "account_access_denied" });
  assert.deepEqual(calls, ["1", "2", "3", "4"]);
});

test("历史按本次请求合并相同查询，逐条检查可见范围，下一次读取重新授权", async (t) => {
  const calls = [];
  let visible = "visible";
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    assert.equal(headers["X-Customer-Id"], subject.customerId);
    calls.push(url.pathname);
    if (url.pathname === "/internal/xme/access") return Response.json({ enabled: true });
    assert.equal(url.pathname, "/internal/mcp/tools/get_fund_flows");
    if (url.searchParams.get("pageNum") === "2") return new Response(null, { status: 403 });
    return Response.json({ rows: [{ id: visible }] });
  });
  const upstreams = createUpstreams({ crmClientUrl: "http://crm.test", saasUrl: "http://saas.test", saasTenantCode: "0017", crmToken: "test" });
  const store = { history: async () => ({ items: Array.from({ length: 10 }, (_, i) => {
    const parameters = i % 2 ? { pageNum: 1, type: "wallet" } : { type: "wallet", pageNum: 1 };
    if (i >= 8) parameters.pageNum = 2;
    const ids = [i % 2 ? "visible" : "hidden"];
    return { result: { text: String(i), references: [{ tool: "get_fund_flows", parameters, ids }] } };
  }) }) };
  const turns = createTurnService({ store, upstreams });
  const { items: history } = await turns.history(subject, "conversation");
  assert.equal(calls.length, 3);
  assert.deepEqual(history[0].result, { code: "account_access_denied" });
  assert.equal(history[1].result.text, "1");
  assert.deepEqual(history[9].result, { code: "crm_access_denied" });
  visible = "hidden";
  const { items: updated } = await turns.history(subject, "conversation");
  assert.equal(calls.length, 6);
  assert.deepEqual(updated[1].result, { code: "account_access_denied" });
  assert.equal(updated[0].result.text, "0");
});

const databaseUrl = process.env.XME_TEST_DATABASE_URL;
test("历史按十轮翻页，同秒新增记录不影响后续页和客户隔离", { skip: !databaseUrl }, async (t) => {
  assert.equal(new URL(databaseUrl).pathname, "/xme_agent_test");
  const pool = createAgentPool({ uri: databaseUrl });
  const db = await pool.getConnection();
  t.after(async () => {
    await db.rollback();
    db.release();
    await pool.end();
  });
  await db.beginTransaction();
  const conversation = randomUUID();
  await db.execute("INSERT INTO xme_agent_conversation(conversation_id, customer_id, title) VALUES (?, ?, 'test')",
    [conversation, subject.customerId]);
  let calls = 0;
  const store = new AgentStore({ execute(...args) { calls++; return db.execute(...args); } });
  const empty = { items: [], hasMore: false, nextCursor: null };
  assert.deepEqual(await store.history(subject, conversation), empty);
  calls = 0;
  const rows = Array.from({ length: 103 }, (_, i) => [
    randomUUID(), conversation, i === 102 ? "another" : subject.customerId, randomUUID(), String(i),
    i === 101 ? "failed" : "completed",
    JSON.stringify({ text: String(i) }),
    "2026-01-01 00:00:00",
  ]);
  await db.query(`INSERT INTO xme_agent_turn
    (request_id,conversation_id,customer_id,client_message_id,question,status,response_payload,created_at)
    VALUES ?`, [rows]);
  const history = await store.history(subject, conversation);
  assert.equal(calls, 1);
  assert.equal(history.items.length, 10);
  assert.equal(history.items[0].question, "92");
  assert.equal(history.items.at(-1).question, "101");
  assert.equal(history.nextCursor, rows[92][0]);

  // 新的提问不能挤走较早页中的记录。相同秒内依靠主键保持顺序。
  await db.execute("INSERT INTO xme_agent_turn (request_id,conversation_id,customer_id,client_message_id,question,status) VALUES (?, ?, ?, ?, 'new', 'running')",
    [randomUUID(), conversation, subject.customerId, randomUUID()]);
  let page = history;
  const questions = page.items.map(turn => turn.question);
  while (page.hasMore) {
    assert.ok(questions.length < 102);
    page = await store.history(subject, conversation, page.nextCursor);
    questions.unshift(...page.items.map(turn => turn.question));
  }
  assert.deepEqual(questions, Array.from({ length: 102 }, (_, i) => String(i)));
  assert.equal(page.nextCursor, null);
  assert.deepEqual(await store.history(subject, conversation, rows[0][0]), empty);
  assert.deepEqual(await store.history(subject, conversation, rows[102][0]), empty);

  await assert.rejects(store.history({ customerId: "another" }, conversation), { status: 404 });
});
