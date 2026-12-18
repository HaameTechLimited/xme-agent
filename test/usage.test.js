import assert from "node:assert/strict";
import test from "node:test";
import { AgentStore } from "../src/store.js";
import { reportUsage } from "../src/usage.js";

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
