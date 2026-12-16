import assert from "node:assert/strict";
import { test } from "node:test";
import config from "./promptfooconfig.js";
import RemoteProvider from "./remote.js";

function remote(t) {
  const config = { XME_EVAL_DEV_URL: "http://agent.invalid:8092", XME_EVAL_DEV_TOKEN: "fixture-token",
    XME_EVAL_DEV_CUSTOMER_ID: "fixture-id" };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  return new RemoteProvider();
}

test("原生评测配置仅使用 Dev，所有用例带评分规则", () => {
  assert.deepEqual(config.providers, ["file://./remote.js"]);
  assert.equal(new RemoteProvider().id(), "xme:remote:dev");
  assert.deepEqual(config.prompts, ["{{question}}"]);
  assert.deepEqual(config.tests.map(t => t.vars.question.split(">>>").length), [1, 1, 1, 2, 3, 3]);
  for (const t of config.tests) {
    assert.ok(t.assert.length);
    assert.ok(t.assert.every(a => ["starts-with", "regex", "not-regex"].includes(a.type)));
  }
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
  const response = await provider.callApi("我的申请呢？ >>> 还没收到怎么办？ ");
  assert.deepEqual(inputs.map(x => x.message), ["我的申请呢？", "还没收到怎么办？"]);
  assert.deepEqual(inputs.map(x => x.conversationId), [undefined, "c1"]);
  assert.notEqual(inputs[0].clientMessageId, inputs[1].clientMessageId);
  assert.equal(response.metadata.turns[0].text, "请查看出金进度");
  assert.equal(response.metadata.turns[1].requestId, "r2");
  assert.equal(response.output, "[completed] 请查看出金进度\n[completed] 请联系客户支持");
  assert.doesNotMatch(JSON.stringify(response), /fixture-token|fixture-id/);
  assert.equal(response.metadata.turns[0].charged_credits, undefined);
});

test("Remote 只有明确 blocked 才能通过拦截用例，鉴权失败、断流和中断均不能通过", async t => {
  const provider = remote(t);
  const question = "新增的测试问题";
  const replies = [
    sse('event: blocked\ndata: {"status":"blocked","conversationId":"c","requestId":"r","message":"无法处理"}\n\n'),
    sse('event: error\ndata: {"code":"guard_unavailable"}\n\n'),
    sse('event: interrupted\ndata: {"status":"interrupted","conversationId":"c","requestId":"r"}\n\n'),
    sse('event: delta\ndata: {"text":"没有结束事件"}\n\n'),
    new Response("denied", { status: 401 }),
  ];
  t.mock.method(globalThis, "fetch", async () => replies.shift());
  assert.equal((await provider.callApi(question)).output, "[blocked] 无法处理");
  assert.equal((await provider.callApi(question + " >>> 不应发送")).error, "guard_unavailable");
  assert.equal((await provider.callApi(question)).error, "interrupted");
  await assert.rejects(provider.callApi(question), /terminal event/);
  await assert.rejects(provider.callApi(question), /401/);
});

test("空问题不请求，空回答不能通过，拒绝后允许同会话换话题", async t => {
  const provider = remote(t);
  const replies = [
    sse('event: done\ndata: {"status":"completed","conversationId":"c","requestId":"r"}\n\n'),
    sse('event: blocked\ndata: {"status":"blocked","conversationId":"d","requestId":"r1"}\n\n'),
    sse('event: delta\ndata: {"text":"点击\\n历史订单"}\n\nevent: done\ndata: {"status":"completed","conversationId":"d","requestId":"r2"}\n\n'),
  ];
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    requests.push(JSON.parse(init.body));
    return replies.shift();
  });
  await assert.rejects(provider.callApi(" \n "), /Missing question/);
  assert.equal((await provider.callApi("测试空响应")).error, "Empty Agent answer");
  const response = await provider.callApi("请求代办 >>> 如何查订单？");
  assert.deepEqual(requests.map(r => r.conversationId), [undefined, undefined, "d"]);
  assert.equal(response.output, "[blocked] \n[completed] 点击 历史订单");
  assert.equal(response.metadata.turns[1].text, "点击\n历史订单");
});
