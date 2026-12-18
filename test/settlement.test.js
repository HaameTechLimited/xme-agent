import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { configureLogging, withTrace } from "../src/logging.js";
import { createModelRun, drainSettlements } from "../src/models.js";
import { createAgentPool } from "../src/runtime.js";
import { AgentStore } from "../src/store.js";

test("异步结算在回执落库后发出，停机等待确认，失败保留补账流水", async t => {
  const logs = [];
  t.after(configureLogging({}, { write: line => logs.push(JSON.parse(line)) }));
  for (const success of [true, false]) {
    const pending = Promise.withResolvers();
    const receipts = [];
    const confirmed = [];
    const batches = [];
    const run = createModelRun({
      turn: { id: "test" }, signal: new AbortController().signal, periodId: "current",
      settings: { guardModel: "test/guard", reasoningModel: "test/main", platform: { guardRules: "rules" } },
      store: {
        newAttempt: async () => {},
        recordReceipt: async id => receipts.push(id),
        charged: async ids => confirmed.push(...ids),
      },
      upstreams: { chargeBatch(batch) { batches.push(batch); return pending.promise; } },
      router: {
        model: id => ({ id }),
        send: () => ({
          async *[Symbol.asyncIterator]() {},
          result: async () => ({ stopReason: "stop", content: [{ type: "text", text: '{"verdict":"BLOCK"}' }],
            usage: { cost: { totalFromProvider: true, total: 0.001 } } }),
        }),
      },
    });
    await withTrace(null, async () => {
      assert.equal(await (await run.startGuard("test")).decision, false);
      assert.equal(receipts.length, 1);
      run.settleAsync();
    });
    assert.deepEqual(batches.map(batch => batch.map(item => item.id)), [receipts]);
    assert.deepEqual(confirmed, []);
    const drain = drainSettlements();
    if (success) pending.resolve();
    else pending.reject(new Error("private-provider-error"));
    await drain;
    assert.deepEqual(confirmed, success ? receipts : []);
    assert.equal(logs.at(-1).event, success ? "credit.settled" : "credit.pending");
    assert.ok(logs.at(-1).settlement_ms >= 0);
    if (success) assert.equal(logs.at(-1).charged_credits, 0.1);
  }
  assert.doesNotMatch(JSON.stringify(logs), /private-provider-error/);
});

const url = process.env.XME_TEST_DATABASE_URL;
test("租户库已知费用按十进制占用，读取余额期间结算的记录触发重读", { skip: !url }, async t => {
  assert.equal(new URL(url).pathname, "/xme_agent_test");
  const pool = createAgentPool({ uri: url });
  const db = await pool.getConnection();
  t.after(async () => { db.release(); await pool.end(); });
  const sql = await readFile(new URL("../sql/xme-agent.sql", import.meta.url), "utf8");
  const table = sql.match(/CREATE TABLE IF NOT EXISTS xme_agent_model_attempt[^;]+;/)[0];
  await db.query(table.replace("CREATE TABLE", "CREATE TEMPORARY TABLE"));
  const store = new AgentStore(db);
  await db.query(`INSERT INTO xme_agent_model_attempt
    (attempt_id, request_id, period_id, stage, model_id, amount_usd) VALUES
    ('a', 'q1', 'current', 'guard', 'test', 0.001),
    ('b', 'q2', 'current', 'reasoning', 'test', 0.000000000000000001),
    ('c', 'q3', 'current', 'reasoning', 'test', NULL)`);
  const watermark = await store.creditWatermark();
  const credit = { availableCredit: "0.100000000000000100", watermark };
  await assert.rejects(store.checkCredit(db, credit), { code: "credit_exhausted", retryCredit: false });
  await store.checkCredit(db, { ...credit, availableCredit: "0.100000000000000101" });
  await store.charged(["a"]);
  await assert.rejects(store.checkCredit(db, credit), { code: "credit_exhausted", retryCredit: true });
  await store.checkCredit(db, { ...credit, watermark: await store.creditWatermark() });
});
