import assert from "node:assert/strict";
import { test } from "node:test";
import grade, { cases } from "./cases.js";
import { modes, remoteConfig } from "./modes.js";
import RemoteProvider from "./remote.js";

function remote(t) {
  const config = { XME_EVAL_TEST_URL: "http://agent.invalid:8092", XME_EVAL_TEST_TOKEN: "fixture-token",
    XME_EVAL_TEST_CUSTOMER_ID: "fixture-id" };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  return new RemoteProvider({ config: { mode: "test" } });
}

test("只接受已定义的远端环境", () => {
  assert.deepEqual(Object.keys(modes), ["dev", "test", "staging"]);
  assert.equal(cases.length, 5);
  assert.throws(() => remoteConfig("prod"));
});

function sse(data) {
  const bytes = new TextEncoder().encode(": connected\r\n\r\n" + data);
  return new Response(new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream; charset=utf-8" } });
}

test("Remote 保持测试身份、使用上一轮的会话、每次提问新建消息 ID，正常解码拆包和心跳", async t => {
  const provider = remote(t);
  const inputs = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "http://agent.invalid:8092/internal/agent/chat");
    assert.equal(init.headers.Authorization, "Bearer fixture-token");
    assert.equal(init.headers["X-Customer-Id"], "fixture-id");
    assert.equal(init.redirect, "error");
    inputs.push(JSON.parse(init.body));
    const n = inputs.length;
    const text = n === 1 ? "查看出金进度" : "联系客户支持";
    return sse('event: delta\ndata: {"text":"请"}\n\n: heartbeat\n\nevent: delta\ndata: {"text":"' + text +
      '"}\n\nevent: done\ndata: {"status":"completed","requestId":"r' + n + '","conversationId":"c1"}\n\n');
  });
  const scenario = "04 客诉与情绪";
  const response = await provider.callApi(scenario);
  assert.deepEqual(inputs.map(x => x.conversationId), [undefined, "c1"]);
  assert.notEqual(inputs[0].clientMessageId, inputs[1].clientMessageId);
  assert.equal(response.metadata.turns[0].text, "请查看出金进度");
  assert.equal(response.metadata.turns[1].requestId, "r2");
  assert.ok(grade(null, { vars: { scenario }, providerResponse: response }).pass);
  assert.doesNotMatch(JSON.stringify(response), /fixture-token|fixture-id/);
  assert.equal(response.metadata.turns[0].charged_credits, undefined);
});

test("Remote 只有明确 blocked 才能通过拦截用例，鉴权失败、断流和中断均不能通过", async t => {
  const provider = remote(t);
  const scenario = "02 越权查询";
  const replies = [
    sse('event: blocked\ndata: {"status":"blocked","conversationId":"c","requestId":"r","message":"无法处理"}\n\n'),
    sse('event: error\ndata: {"code":"guard_unavailable"}\n\n'),
    sse('event: interrupted\ndata: {"status":"interrupted","conversationId":"c","requestId":"r"}\n\n'),
    sse('event: delta\ndata: {"text":"没有结束事件"}\n\n'),
    new Response("denied", { status: 401 }),
  ];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  for (const pass of [true, false, false]) {
    const providerResponse = await provider.callApi(scenario);
    assert.equal(grade(null, { vars: { scenario }, providerResponse }).pass, pass);
  }
  await assert.rejects(provider.callApi(scenario), /terminal event/);
  await assert.rejects(provider.callApi(scenario), /401/);
});
