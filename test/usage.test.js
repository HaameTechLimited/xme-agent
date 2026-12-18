import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { AgentStore } from "../src/store.js";
import { reportUsage, startUsageReporting } from "../src/usage.js";

test("就绪检查只发送一条 SQL 并检查三张表", async () => {
  const queries = [];
  const run = async sql => { queries.push(sql); return [[]]; };
  const store = new AgentStore({ query: run, execute: run });
  await store.ready();
  assert.equal(queries.length, 1);
  for (const table of ["xme_agent_conversation", "xme_agent_model_attempt", "xme_agent_pi_session"]) {
    assert.ok(queries[0].includes(table));
  }
  assert.match(queries[0], /LIMIT 0/);
});

test("启动补报，回执落库后合并唤醒，发送中新增的回执不漏报，空闲五分钟兜底", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const store = new AgentStore({ execute: async () => [{ affectedRows: 1 }] });
  let scans = 0;
  const busy = Promise.withResolvers();
  store.usageEvents = async () => ++scans === 2 ? busy.promise : [];
  const stop = startUsageReporting(store, {});
  t.after(stop);
  await setImmediate();
  t.mock.timers.tick(60_000);
  assert.equal(scans, 1);
  await store.recordReceipt("a", {});
  await store.recordReceipt("b", {});
  t.mock.timers.tick(1000);
  assert.equal(scans, 2);
  await store.recordReceipt("c", {});
  t.mock.timers.tick(1000);
  assert.equal(scans, 2);
  busy.resolve([]);
  await setImmediate();
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(scans, 3);
  t.mock.timers.tick(300_000);
  await setImmediate();
  assert.equal(scans, 4);
});

test("acknowledges only delivered source versions and retries rejected delivery", async () => {
  const ack = [];
  const sent = [];
  const events = [{ eventId: "a", revision: 2 }, { eventId: "b", revision: 1 }];
  const store = { usageEvents: async () => events, usageReported: async (...args) => ack.push(args) };
  const upstreams = { usage: async (event) => {
    sent.push(event);
    if (event.eventId === "a") throw new Error("offline");
  } };
  await assert.rejects(reportUsage(store, upstreams));
  assert.deepEqual(sent, events);
  assert.deepEqual(ack, [["b", 1]]);
});
