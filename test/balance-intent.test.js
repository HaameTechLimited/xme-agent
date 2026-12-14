import assert from "node:assert/strict";
import test from "node:test";
import { createTurnTools } from "../src/tools.js";

function tools(question, fetchTool = () => assert.fail("unexpected CRM lookup")) {
  return createTurnTools({ question, config: { platform: {}, tenant: {} }, fetchTool });
}

test("explanations and comparisons never trigger a direct balance or history lookup", () => {
  for (const question of [
    "这个账户有什么用？", "怎么查我的余额？", "解释尾号 2048 的交易账户余额", "对比这两个账户的余额",
    "What is an account balance?", "How do I check my balance?", "Compare my wallet and account balance",
  ]) {
    const turn = tools(question);
    assert.equal(turn.needsPrevious, false, question);
    assert.equal(turn.directReply(), null, question);
  }
});

test("only a balance follow-up reuses a selected account, and still checks its current ownership", async () => {
  const previous = { kind: "trading", id: "old" };
  const turn = tools("这个账户现在还有多少？", async (_, params) => {
    assert.deepEqual(params, {});
    return [{ accountRef: "new", account: "***2048" }];
  });
  assert.equal(turn.needsPrevious, true);
  assert.equal(turn.directReply(), null);
  assert.match((await turn.directReply(previous)).text, /没有找到/);
  assert.equal(tools("Show me its balance").needsPrevious, true);
});

test("explicit suffixes and wallet currencies bypass the last selection", async () => {
  const account = { accountRef: "new", account: "***2048" };
  const trading = tools("Show the balance of that account ending in 2048", async (_, params) =>
    params.accountRef ? { ...account, currency: "USD", balance: "12.00" } : [account]);
  assert.equal(trading.needsPrevious, false);
  assert.equal((await trading.directReply()).selected.id, "new");
  const wallet = tools("查一下这个欧元钱包余额", async () => [
    { id: "usd", currency: "USD", balance: "1" }, { id: "eur", currency: "EUR", balance: "2" },
  ]);
  assert.equal(wallet.needsPrevious, false);
  assert.equal((await wallet.directReply({ kind: "wallet", id: "usd" })).text, "钱包余额为 EUR 2。");
  assert.match((await tools("balance?").directReply()).text, /请选择要查询的余额/);
});
