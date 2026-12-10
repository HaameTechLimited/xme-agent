import assert from "node:assert/strict";
import test from "node:test";
import { reportUsage } from "../src/usage.js";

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
