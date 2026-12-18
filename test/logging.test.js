import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { test } from "node:test";
import { createHttpServer } from "../src/http.js";
import { beginModel, configureLogging, log, traceId, traceSummary, withTrace } from "../src/logging.js";
import { createLogstash } from "../src/logstash.js";
import { createTurnService } from "../src/turn.js";
import { createUpstreams } from "../src/upstreams.js";

const trace = "0123456789abcdef0123456789abcdef";

async function listen(server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("stdout and TCP receive the same JSON lines with isolated async trace contexts", async (t) => {
  let received = "";
  const server = createServer((socket) => socket.on("data", (chunk) => { received += chunk; }));
  const port = await listen(server);
  const lines = [];
  const close = configureLogging({ APP_ENV: "dev", HCS_LOGSTASH_DESTINATION: "127.0.0.1:" + port },
    { write: (line) => lines.push(line) });
  log.setBindings({ tenant: "0017" });
  t.after(() => server.close());
  await Promise.all([trace, "malformed"].map((header, index) => withTrace(header, async () => {
    const id = traceId();
    for (let n = 0; n <= index; n++) beginModel("reasoning");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(traceId(), id);
    log.debug("hidden");
    log.info({ event: "probe", index, ...traceSummary() }, "ready");
  })));
  await close();
  assert.equal(received, lines.join(""));
  assert.equal(lines.length, 2);
  const [first, second] = lines.map((line) => JSON.parse(line));
  assert.equal(first.tenant, "0017");
  assert.equal(first.service, "xme-agent");
  assert.equal(first.env, "dev");
  assert.equal(first.level, "INFO");
  assert.match(first["@timestamp"], /Z$/);
  assert.equal(first.trace_id, trace);
  assert.deepEqual(lines.map((line) => JSON.parse(line).event_seq), [1, 1]);
  assert.equal(first.reasoning_calls, 1);
  assert.equal(second.reasoning_calls, 2);
  assert.match(second.trace_id, /^[a-f0-9]{32}$/);
  assert.notEqual(first.trace_id, second.trace_id);
  assert.equal(traceId(), undefined);
});

test("collector outage bounds the queue and reconnects without blocking writes", { timeout: 4000 }, async (t) => {
  const server = createServer();
  const port = await listen(server);
  server.close();
  await once(server, "close");
  const warnings = [];
  const offline = Promise.withResolvers();
  const transport = createLogstash("127.0.0.1:" + port, ({ event }) => {
    warnings.push(event);
    if (event === "logstash.disconnected") offline.resolve();
  }, { capacity: 2, retryMs: 30 });
  t.after(async () => {
    await transport.close();
    server.close();
  });
  await offline.promise;
  for (const id of [1, 2, 3]) transport.write(JSON.stringify({ id }) + "\n");
  assert.deepEqual(warnings, ["logstash.disconnected", "logstash.dropped"]);
  const connected = once(server, "connection");
  await listen(server, port);
  const [socket] = await connected;
  let data = "";
  for await (const chunk of socket) {
    data += chunk;
    if (data.endsWith('2}\n')) break;
  }
  assert.equal(data, '{"id":1}\n{"id":2}\n');
});

test("chat records BLOCK separately from invalid verdicts and redacts request and error details", async (t) => {
  const records = [];
  const close = configureLogging({ LOG_LEVEL: "debug" }, { write: (line) => records.push(JSON.parse(line)) });
  const verdicts = ['{"verdict":"BLOCK"}', "private-malformed-answer"];
  const turns = createTurnService({
    store: {
      creditWatermark: async () => "2026-01-01 00:00:00.000000",
      existing: async () => undefined,
      begin: async (_, input) => ({ id: randomUUID(), conversationId: randomUUID(), status: "running", question: input.message }),
      newAttempt: async () => {}, recordReceipt: async () => {}, finish: async () => true,
    },
    upstreams: {
      settings: async () => {
        if (!verdicts.length) throw new Error("private-upstream-error");
        return { guardModel: "owner/guard", reasoningModel: "owner/model", periodId: "period",
          tenant: { version: "1" }, platform: { version: "1", guardRules: "private-rules" } };
      },
    },
    router: {
      model: (id) => ({ id }),
      send: () => ({
        async *[Symbol.asyncIterator]() {},
        result: async () => ({ stopReason: "stop", content: [{ type: "text", text: verdicts.shift() }] }),
      }),
    },
  });
  const server = createHttpServer({ turns, gatewayToken: "private-auth" });
  const port = await listen(server);
  t.after(async () => {
    server.close();
    await close();
  });
  async function chat() {
    const response = await fetch("http://127.0.0.1:" + port + "/internal/agent/chat", {
      method: "POST", headers: { "X-Trace-Id": trace, "Content-Type": "application/json",
        Authorization: "Bearer private-auth", "X-Customer-Id": "private-customer" },
      body: JSON.stringify({ clientMessageId: randomUUID(), message: "private-question" }),
    });
    assert.equal(response.headers.get("X-Trace-Id"), trace);
    return response.text();
  }
  const blocked = await chat();
  assert.match(blocked, /event: blocked/);
  const guard = records.find((item) => item.event === "guard.completed");
  assert.equal(guard.verdict, "BLOCK");
  assert.equal(guard.model, "owner/guard");
  assert.ok(blocked.includes(guard.request_id) && blocked.includes(guard.conversation_id));
  assert.equal(records.at(-1).status, "blocked");
  assert.equal(records.at(-1).level, "INFO");
  for (const field of ["startup_ms", "settings_ms", "existing_lookup_ms", "credit_watermark_ms", "begin_transaction_ms",
    "history_load_ms", "guard_reserve_ms", "finish_ms"]) {
    assert.ok(Number.isInteger(records.at(-1)[field]), field);
  }
  assert.equal(records.at(-1).first_text_ms, undefined);
  assert.equal(records.at(-1).last_text_ms, undefined);
  assert.match(await chat(), /guard_unavailable/);
  assert.ok(records.some((item) => item.event === "guard.failed" && item.level === "ERROR"));
  assert.equal(records.at(-1).event, "chat.failed");
  assert.match(await chat(), /agent_unavailable/);
  assert.ok(records.at(-1).startup_ms >= records.at(-1).settings_ms);
  assert.equal(records.at(-1).finish_ms, undefined);
  assert.match(records.at(-1).stack_trace, /http\.js:\d+/);
  assert.ok(records.every((item) => item.trace_id === trace));
  assert.doesNotMatch(JSON.stringify(records), /private-/);
});

test("正文耗时只统计实际写出的非空 delta，包含回放，排除进度和空白", async (t) => {
  const records = [];
  const close = configureLogging({}, { write: line => records.push(JSON.parse(line)) });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const turn = { id: randomUUID(), conversationId: randomUUID(), status: "completed", result: { text: "正文" } };
  const turns = {
    async start() {
      now += 10;
      return records.some(r => r.event === "chat.completed") ? { replay: turn } : { turn };
    },
    async run(subject, started, signal, onDelta, deadline, onStatus) {
      onStatus("querying_records");
      onDelta(" ");
      now += 3;
      onDelta("正");
      now += 4;
      onDelta("文");
      now += 5;
      onDelta("\n");
      return { ...turn, streamedLength: 2 };
    },
  };
  const server = createHttpServer({ turns, gatewayToken: "test" });
  const port = await listen(server);
  t.after(async () => { server.close(); await close(); });
  const body = JSON.stringify({ clientMessageId: randomUUID(), message: "test" });
  for (const [first, last, duration] of [[13, 17, 22], [10, 10, 10]]) {
    const response = await fetch("http://127.0.0.1:" + port + "/internal/agent/chat", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Progress": "1",
        Authorization: "Bearer test", "X-Customer-Id": "test" }, body,
    });
    assert.match(await response.text(), /event: done/);
    const summary = records.at(-1);
    assert.equal(summary.first_text_ms, first);
    assert.equal(summary.last_text_ms, last);
    assert.equal(summary.duration_ms, duration);
    assert.equal(summary.startup_ms, 10);
  }
  assert.doesNotMatch(JSON.stringify(records), /正文/);
});

test("internal requests propagate the trace and exclude tool query and knowledge content", async (t) => {
  const lines = [];
  const close = configureLogging({ LOG_LEVEL: "debug" }, { write: (line) => lines.push(line) });
  t.after(close);
  const api = createUpstreams({ crmClientUrl: "http://crm", saasUrl: "http://saas", saasTenantCode: "0017",
    crmToken: "private-token", saasToken: "private-token" });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.headers["X-Trace-Id"], trace);
    if (url.pathname.endsWith("/access")) {
      assert.match(options.headers["X-XME-QA-SHA256"], /^[a-f0-9]{64}$/);
      assert.doesNotMatch(String(url) + JSON.stringify(options), /private-question/);
      return Response.json({ enabled: true, version: "1", systemPrompt: "" });
    }
    assert.equal(options.headers["X-XME-QA-SHA256"], undefined);
    if (url.pathname.endsWith("/runtime")) return Response.json({ enabled: true, version: "1", systemPrompt: "",
      guardRules: "private-policy", guardModel: "owner/guard", reasoningModel: "owner/model",
      limits: { perMinute: 3, perDay: 5 }, credit: { available: "1", periodId: "period" } });
    const passage = { title: "private-title", excerpt: "private-text", ref: "knowledge:1", offset: 0, nextOffset: null };
    if (url.pathname.endsWith("/search")) return Response.json([passage]);
    if (url.pathname.endsWith("/read")) return Response.json(passage);
    if (url.pathname.endsWith("/get_trading_details")) return Response.json({ rows: [] });
    return new Response("private-response", { status: 503 });
  });
  await withTrace(trace, async () => {
    const subject = { customerId: "private-customer" };
    await api.settings(subject, undefined, "private-question");
    const summary = traceSummary();
    assert.ok(summary.crm_access_ms >= 0);
    assert.ok(summary.saas_runtime_ms >= 0);
    await api.searchKnowledge(subject, { query: "private-question", keywords: ["private-keyword"] });
    await api.readKnowledge(subject, { ref: "knowledge:1", offset: 0, limit: 1200 });
    await api.clientTool(subject, "get_trading_details", { type: "history", accountId: "private-account" });
    await assert.rejects(api.clientTool(subject, "get_payment_orders", { orderId: "private-order", type: "private-type" }),
      { code: "crm_unavailable" });
  });
  const events = lines.map((line) => JSON.parse(line));
  assert.equal(events.find((item) => item.event === "upstream.failed").http_status, 503);
  assert.equal(events.at(-1).event, "tool.failed");
  assert.equal(events.at(-1).tool, "get_payment_orders");
  assert.equal(events.find((item) => item.event === "tool.filters").query_type, "history");
  assert.equal(events.find((item) => item.event === "tool.completed").result_count, 0);
  assert.match(events.find((item) => item.event === "knowledge.references").ref_hashes[0], /^[a-f0-9]{16}$/);
  assert.equal(events.find((item) => item.event === "knowledge.read").hits, 1);
  assert.equal(events.find((item) => item.event === "knowledge.searched").keyword_count, 2);
  assert.doesNotMatch(lines.join(""), /knowledge:1/);
  assert.doesNotMatch(lines.join(""), /private-/);
});
