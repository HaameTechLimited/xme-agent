import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createOpenRouter } from "../src/models.js";
import { guardPrevious, openPiSession, prepareHistory } from "../src/pi-session.js";

test("守卫只接收上轮可见文本，普通问答无需回查知识库或启动 Pi", async (t) => {
  const manager = SessionManager.inMemory();
  manager.appendMessage({ role: "system", content: "平台指令", timestamp: 1 });
  manager.appendMessage({ role: "user", content: "问".repeat(256) + "超长尾部", timestamp: 2 });
  manager.appendMessage({ role: "assistant", timestamp: 3, content: [
    { type: "thinking", thinking: "内部信息", thinkingSignature: "签名" },
    { type: "text", text: "第一步" }, { type: "text", text: "进入入金页面。" },
  ] });
  const open = t.mock.method(SessionManager, "inMemory");
  const history = await prepareHistory([manager.getHeader(), ...manager.getEntries()], () => assert.fail("没有知识问答引用"));
  assert.deepEqual(guardPrevious(history), { question: "问".repeat(256), reply: "第一步进入入金页面。" });
  assert.equal(open.mock.callCount(), 0);
});

test("关闭知识库后，压缩起点移至仍可用的消息并保留摘要", async (t) => {
  const manager = SessionManager.inMemory();
  const first = manager.appendCustomMessageEntry("xme.knowledge-turn", "", false, { requestId: "knowledge-1" });
  manager.appendMessage({ role: "user", content: "还要继续的流程", timestamp: 2 });
  manager.appendCompaction("之前的摘要", first, 30000);
  const router = createOpenRouter("https://models.test/api/v1", "test-key");
  const pi = await openPiSession({
    modelRun: { reasoningModel: router.model("test/model") }, modelRuntime: await router.sessionRuntime(),
    history: await prepareHistory([manager.getHeader(), ...manager.getEntries()]), systemPrompt: "只读客服", tools: [],
  });
  t.after(() => { pi.unsubscribe(); pi.session.dispose(); });
  const snapshot = pi.snapshot();
  assert.doesNotMatch(JSON.stringify(snapshot), /xme\.knowledge-turn|knowledge-1|systemMessage|cwd/);
  const restored = SessionManager.inMemory(process.cwd(), undefined, snapshot);
  assert.deepEqual(restored.buildSessionContext().messages.map(m => m.summary ?? m.content),
    ["之前的摘要", "还要继续的流程"]);
});

test("快照沿用 Pi 压缩后的上下文，重复压缩与大条目不丢失仍有效的消息", async (t) => {
  const manager = SessionManager.inMemory();
  const ask = (content) => manager.appendMessage({ role: "user", content, timestamp: 0 });
  ask("已被摘要覆盖的消息");
  const kept = ask("需要保留的追问");
  manager.appendCompaction("首次摘要", kept, 30000);
  ask("又一次提问");
  manager.appendCompaction("最新摘要", kept, 30000);
  manager.appendCustomEntry("metadata", "x".repeat(520 * 1024));
  ask("近期问题");

  const router = createOpenRouter("https://models.test/api/v1", "test-key");
  const pi = await openPiSession({
    modelRun: { reasoningModel: router.model("test/model") }, modelRuntime: await router.sessionRuntime(),
    history: await prepareHistory([manager.getHeader(), ...manager.getEntries()]), systemPrompt: "只读客服", tools: [],
  });
  t.after(() => { pi.unsubscribe(); pi.session.dispose(); });
  const snapshot = pi.snapshot();
  const restored = SessionManager.inMemory(process.cwd(), undefined, snapshot);
  assert.deepEqual(restored.buildSessionContext().messages, manager.buildSessionContext().messages);
  assert(!snapshot.some((entry) => entry.message?.content === "已被摘要覆盖的消息"));
});
