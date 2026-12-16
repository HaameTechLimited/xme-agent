import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { configureLogging } from "../src/logging.js";
import { createModelRun, createOpenRouter } from "../src/models.js";

// 保留 Pi 和 OpenAI SDK 的流解析及取消链路，只替换网络和计时器。
async function startStream(t, { stage = "reasoning", remaining = Infinity } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const caller = new AbortController();
  const logs = [];
  const receipts = [];
  const attempts = [];
  const close = configureLogging({}, { write: line => logs.push(JSON.parse(line)) });
  t.after(close);
  let body;
  let signal;
  t.mock.method(globalThis, "fetch", async (_, options) => {
    signal = options.signal;
    const stream = new ReadableStream({
      start(controller) {
        body = controller;
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  });
  const run = createModelRun({
    router: createOpenRouter("https://models.test/api/v1", "test-key"),
    turn: { id: "test", conversationId: "conversation" }, subject: { customerId: "test" },
    signal: caller.signal, modelDeadline: performance.now() + remaining,
    settings: { guardModel: "test/guard", reasoningModel: "test/primary", platform: { guardRules: "test" } },
    store: {
      newAttempt: async info => attempts.push(info),
      recordGeneration: async () => {},
      recordReceipt: async (_, receipt) => receipts.push(receipt),
    },
  });
  const reply = stage === "guard" ? run.startGuard("test").then(({ decision }) => decision).catch(error => error)
    : run.stream({ messages: [{ role: "user", content: "test" }] }, {}, stage).result();
  await flush();
  return {
    caller, signal, reply, receipts, attempts, logs,
    async chunk(delta, finish = null) {
      const data = { id: "gen-test", choices: [{ index: 0, delta, finish_reason: finish }] };
      body.enqueue(Buffer.from(`data: ${JSON.stringify(data)}\n\n`));
      if (finish) body.close();
      await flush();
    },
    async expectTimeout(reason) {
      assert.equal(signal.aborted, true);
      await reply;
      assert.equal(receipts[0].outcome, "aborted");
      const failure = logs.find(row => row.event === (stage === "guard" ? "guard.failed" : "model.failed"));
      assert.equal(failure.timeout, true);
      assert.equal(failure.failure_reason, reason);
    },
  };
}

test("推理超过 20 秒持续输出仍能交付，结束后清除计时器", async t => {
  const stream = await startStream(t);
  for (const text of ["a", "b", "c", "d"]) {
    t.mock.timers.tick(12_000);
    await stream.chunk({ content: text });
  }
  await stream.chunk({}, "stop");
  assert.equal((await stream.reply).content[0].text, "abcd");
  assert.equal(stream.receipts[0].outcome, "completed");
  t.mock.timers.tick(65_000);
  assert.equal(stream.signal.aborted, false);
});

test("收到 HTTP 响应头后仍须在 25 秒内收到首个模型数据包", async t => {
  const stream = await startStream(t);
  t.mock.timers.tick(24_999);
  assert.equal(stream.signal.aborted, false);
  t.mock.timers.tick(1);
  await stream.expectTimeout("first_chunk_timeout");
});

test("推理和工具参数片段重置 15 秒空闲窗口，中断仍保留补账用的生成标识", async t => {
  const stream = await startStream(t);
  t.mock.timers.tick(21_000);
  await stream.chunk({ reasoning: "test" });
  t.mock.timers.tick(14_000);
  await stream.chunk({ tool_calls: [{ index: 0, id: "test", type: "function", function: { name: "get_wallets", arguments: "{" } }] });
  t.mock.timers.tick(14_999);
  assert.equal(stream.signal.aborted, false);
  t.mock.timers.tick(1);
  await stream.expectTimeout("idle_timeout");
  assert.equal(stream.receipts[0].generationId, "gen-test");
});

test("推理持续有输出也受单次 60 秒上限约束", async t => {
  const stream = await startStream(t);
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(10_000);
    await stream.chunk({ content: "x" });
  }
  t.mock.timers.tick(10_000);
  await stream.expectTimeout("total_timeout");
});

test("工具续跑受整轮剩余模型时间约束", async t => {
  const stream = await startStream(t, { remaining: 5_000 });
  t.mock.timers.tick(5_000);
  await stream.expectTimeout("total_timeout");
});

test("整轮模型时间耗尽时不新建调用记录", async t => {
  const stream = await startStream(t, { remaining: -1 });
  assert.equal(stream.attempts.length, 0);
  assert.equal(stream.signal, undefined);
  assert.equal((await stream.reply).stopReason, "error");
  assert.equal(stream.logs.find(row => row.event === "model.rejected").failure_reason, "total_timeout");
});

test("客户端断开继续归类为取消，不计入模型超时", async t => {
  const stream = await startStream(t);
  await stream.chunk({ content: "a" });
  stream.caller.abort();
  await stream.reply;
  const failure = stream.logs.find(row => row.event === "model.failed");
  assert.equal(failure.timeout, false);
  assert.equal(failure.failure_reason, "request_aborted");
});

for (const [stage, limit] of [["guard", 12_000], ["compaction", 20_000]]) {
  test(`${stage} 仍受 ${limit / 1000} 秒固定上限约束`, async t => {
    const stream = await startStream(t, { stage });
    t.mock.timers.tick(limit - 1);
    assert.equal(stream.signal.aborted, false);
    t.mock.timers.tick(1);
    await stream.expectTimeout("total_timeout");
    if (stage === "guard") assert.equal((await stream.reply).code, "guard_unavailable");
  });
}
