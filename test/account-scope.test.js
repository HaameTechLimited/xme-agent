import assert from "node:assert/strict";
import test from "node:test";
import { createTurnTools } from "../src/tools.js";

const config = { tenant: {}, platform: {} };
const accounts = [
  { accountRef: "A", account: "***2048", privateField: "secret", balance: "secret" },
  { accountRef: "B", account: "***5678", privateField: "secret" },
];
const signal = new AbortController().signal;
async function fetchTool(name, params) {
  return params.accountRef ? { ...accounts[0], currency: "USD", balance: "12.00" } : accounts;
}

test("account details must match the requested reference", async () => {
  const tools = createTurnTools({ config, fetchTool, signal });
  const tool = tools.definitions.find(({ name }) => name === "get_trading_accounts");
  await assert.rejects(tool.execute("1", { accountRef: "B" }), { code: "account_access_denied" });
  assert.equal(tools.failure.code, "account_access_denied");
  assert.deepEqual(tools.references, []);
});

test("only allowed account fields go to the model", async () => {
  const tools = createTurnTools({ config, fetchTool, signal });
  const tool = tools.definitions.find(({ name }) => name === "get_trading_accounts");
  const list = await tool.execute("1", {});
  assert.doesNotMatch(list.content[0].text, /secret|balance/);
  const detail = await tool.execute("2", { accountRef: "A" });
  assert.match(detail.content[0].text, /12.00/);
  assert.doesNotMatch(detail.content[0].text, /secret|5678/);
  assert.deepEqual(tools.references.map(({ ids }) => ids), [["A", "B"], ["A"]]);
});
