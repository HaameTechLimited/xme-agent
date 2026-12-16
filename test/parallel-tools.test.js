import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createOpenRouter } from "../src/models.js";
import { openPiSession, prepareHistory } from "../src/pi-session.js";
import { createTurnTools } from "../src/tools.js";

const config = { tenant: { knowledgeEnabled: true }, platform: {} };

test("Pi 允许只读业务工具并发，含知识搜索或读取的批次仍按顺序执行", async t => {
  const tools = createTurnTools({ config, signal: new AbortController().signal });
  const router = createOpenRouter("https://models.test/api/v1", "test-key");
  const pi = await openPiSession({
    modelRun: { reasoningModel: router.model("test/model") }, modelRuntime: await router.sessionRuntime(),
    history: await prepareHistory(), systemPrompt: "只读客服", tools: tools.definitions,
  });
  t.after(() => { pi.unsubscribe(); pi.session.dispose(); });
  assert.equal(pi.session.agent.toolExecution, "parallel");
  const sequential = pi.session.agent.state.tools.filter(tool => tool.executionMode === "sequential");
  assert.deepEqual(sequential.map(tool => tool.name), ["search_knowledge", "read_knowledge"]);
});

test("同轮 CRM 最多四路并发，先返回的请求释放名额，引用及追问线索按原顺序记录", async () => {
  const pending = new Map();
  const tools = createTurnTools({
    config, signal: new AbortController().signal,
    fetchTool(name, args) {
      const { promise, resolve } = Promise.withResolvers();
      pending.set(args.accountRef ?? name, resolve);
      return promise;
    },
  });
  const run = (name, args) => tools.definitions.find(tool => tool.name === name).execute(name, args);
  const calls = Promise.all([run("get_wallets", {}), ...["A", "B", "C", "D"].map(accountRef =>
    run("get_trading_accounts", { accountRef }))]);
  await flush();
  assert.deepEqual([...pending.keys()], ["get_wallets", "A", "B", "C"]);
  pending.get("C")({ accountRef: "C" });
  await flush();
  assert.ok(pending.has("D"));
  for (const accountRef of ["D", "B", "A"]) pending.get(accountRef)({ accountRef });
  pending.get("get_wallets")([{ id: "wallet" }]);
  await calls;
  assert.deepEqual(tools.references.flatMap(r => r.ids), ["wallet", "A", "B", "C", "D"]);
  assert.deepEqual(tools.query, { tool: "get_trading_accounts" });
});
