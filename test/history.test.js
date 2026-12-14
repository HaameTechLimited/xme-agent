import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createAgentPool } from "../src/runtime.js";
import { AgentStore } from "../src/store.js";
import { createTurnService } from "../src/turn.js";
import { createUpstreams } from "../src/upstreams.js";

const subject = { customerId: "history-owner" };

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
  const upstreams = createUpstreams({ crmUrl: "http://crm.test", saasUrl: "http://saas.test", saasTenantCode: "0017", crmToken: "test" });
  const store = { history: async () => Array.from({ length: 100 }, (_, i) => {
    const parameters = i % 2 ? { pageNum: 1, type: "wallet" } : { type: "wallet", pageNum: 1 };
    if (i >= 98) parameters.pageNum = 2;
    const ids = [i % 2 ? "visible" : "hidden"];
    return { result: { text: String(i), references: [{ tool: "get_fund_flows", parameters, ids }] } };
  }) };
  const turns = createTurnService({ store, upstreams });
  const history = await turns.history(subject, "conversation");
  assert.equal(calls.length, 3);
  assert.deepEqual(history[0].result, { code: "account_access_denied" });
  assert.equal(history[1].result.text, "1");
  assert.deepEqual(history[99].result, { code: "crm_access_denied" });
  visible = "hidden";
  const updated = await turns.history(subject, "conversation");
  assert.equal(calls.length, 6);
  assert.deepEqual(updated[1].result, { code: "account_access_denied" });
  assert.equal(updated[0].result.text, "0");
});

const databaseUrl = process.env.XME_TEST_DATABASE_URL;
test("一次查询返回本人最近百轮，按时间及主键排序，追问只读取窗口内上一次成功选择", { skip: !databaseUrl }, async (t) => {
  assert.equal(new URL(databaseUrl).pathname, "/xme_agent_test");
  const pool = createAgentPool(databaseUrl);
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
  assert.deepEqual(await store.history(subject, conversation), []);
  calls = 0;
  const selected = { kind: "trading", id: "account" };
  const rows = Array.from({ length: 103 }, (_, i) => [
    randomUUID(), conversation, i === 102 ? "another" : subject.customerId, randomUUID(), String(i),
    i === 101 ? "failed" : "completed",
    JSON.stringify({ text: String(i), selected: i === 2 ? selected : i < 2 || i > 100 ? { id: "other" } : undefined }),
    "2026-01-01 00:00:00",
  ]);
  await db.query(`INSERT INTO xme_agent_turn
    (request_id,conversation_id,customer_id,client_message_id,question,status,response_payload,created_at)
    VALUES ?`, [rows]);
  const history = await store.history(subject, conversation);
  assert.equal(calls, 1);
  assert.equal(history.length, 100);
  assert.equal(history[0].question, "2");
  assert.equal(history.at(-1).question, "101");
  assert.deepEqual(await store.latestSelection(subject, conversation), selected);
  assert.equal(calls, 2);

  // 新的提问不能挤走较早页中的记录。相同秒内依靠主键保持顺序。
  await db.execute("INSERT INTO xme_agent_turn (request_id,conversation_id,customer_id,client_message_id,question,status) VALUES (?, ?, ?, ?, 'new', 'running')",
    [randomUUID(), conversation, subject.customerId, randomUUID()]);
  const older = await store.history(subject, conversation, history[0].id);
  assert.deepEqual(older.map((turn) => turn.question), ["0", "1"]);
  assert.deepEqual(await store.history(subject, conversation, older[0].id), []);
  assert.deepEqual(await store.history(subject, conversation, rows[102][0]), []);

  await db.execute("UPDATE xme_agent_turn SET status = 'failed' WHERE request_id = ?", [rows[2][0]]);
  assert.equal(await store.latestSelection(subject, conversation), undefined);
  await assert.rejects(store.history({ customerId: "another" }, conversation), { status: 404 });
  assert.equal(await store.latestSelection({ customerId: "another" }, conversation), undefined);
});
