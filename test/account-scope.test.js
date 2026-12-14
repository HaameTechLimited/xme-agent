import assert from "node:assert/strict";
import test from "node:test";
import { createTurnTools, resultIds } from "../src/tools.js";

const config = { tenant: {}, platform: {} };
const accounts = [
  { accountRef: "A", account: "***2048", privateField: "secret", balance: "secret" },
  { accountRef: "B", account: "***5678", privateField: "secret" },
];
const signal = new AbortController().signal;
const calls = [];
async function fetchTool(name, params) {
  calls.push(params);
  return params.accountRef ? { ...accounts[0], currency: "USD", balance: "12.00" } : accounts;
}

test("follow-up reads only the selected account and checks current ownership", async () => {
  const tools = createTurnTools({ question: "这个账户现在还有多少", config, fetchTool, signal });
  const reply = await tools.directReply({ id: "A", kind: "trading" });
  assert.match(reply.text, /USD 12.00/);
  assert.deepEqual(calls, [{}, { accountRef: "A" }]);
  assert.deepEqual(resultIds(accounts), ["A", "B"]);
  assert.deepEqual(resultIds({ accountRef: "A" }), ["A"]);
});

test("only allowed account fields go to the model", async () => {
  const tools = createTurnTools({ question: "比较我的账户", config, fetchTool, signal });
  const tool = tools.definitions.find(({ name }) => name === "get_trading_accounts");
  const list = await tool.execute("1", {});
  assert.doesNotMatch(list.content[0].text, /secret|balance/);
  const detail = await tool.execute("2", { accountRef: "A" });
  assert.match(detail.content[0].text, /12.00/);
  assert.doesNotMatch(detail.content[0].text, /secret|5678/);
});
