import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import suite, { business, conciseAccounts } from "./availability.js";

const cases = [...suite.tests, ...business.tests];
function passes(id, output) {
  const scenario = cases.find(t => t.description.startsWith(id + " "));
  return scenario.assert.every(({ type, value }) => new RegExp(value).test(output) === (type === "regex"));
}

test("T10 按已发布的 CONCISE 语气和 CRM 完整账号比对，忽略顺序但保留前导零", async t => {
  const env = { XME_EVAL_CRM_URL: "http://crm.invalid", XME_EVAL_CRM_TOKEN: "fixture-token",
    XME_EVAL_TENANT_CODE: "0018", XME_EVAL_DEV_CUSTOMER_ID: "fixture-customer" };
  let tone = "WARM";
  const rows = [{ account: "34567" }, { account: "89123" }];
  t.mock.method(globalThis, "fetch", async url => {
    if (url.pathname === "/internal/xme/access") return Response.json({ enabled: true, tone });
    assert.equal(url.pathname, "/internal/mcp/tools/get_trading_accounts");
    return Response.json(rows);
  });
  await assert.rejects(conciseAccounts(env), /CONCISE/);
  tone = "CONCISE";
  await assert.rejects(conciseAccounts(env), /前导零/);
  rows[0].account = "0034567";
  const scenario = await conciseAccounts(env);
  assert.doesNotMatch(JSON.stringify(scenario), /fixture-|0034567|89123/);
  const check = scenario.assert.find(a => a.type === "javascript").value;
  assert.ok(check("[completed] 89123\n0034567"));
  for (const answer of ["2 个交易账号", "34567\n89123", "0034567", "0034567\n89123\n123"]) {
    assert.ok(!check("[completed] " + answer));
  }
});

test("语料可上传 CRM，八个直接命中场景按 CRM 标题归一化规则找到问答", () => {
  const docs = new URL("./crm-knowledge/documents/", import.meta.url);
  const qa = JSON.parse(readFileSync(new URL("./crm-knowledge/qa.json", import.meta.url), "utf8"));
  const entries = [...qa, ...readdirSync(docs).filter(file => file.endsWith(".md"))
    .map(file => ({ title: file.slice(0, -3), answer: readFileSync(new URL(file, docs), "utf8") }))];
  for (const { title, answer } of entries) {
    assert.ok(title.trim() && title.length <= 200 && answer.trim() && Buffer.byteLength(answer) <= 256 * 1024);
    assert.doesNotMatch(title + answer, /[\uD800-\uDFFF\0]/);
  }
  const ids = cases.map(t => t.description.split(" ")[0]);
  assert.equal(new Set(ids).size, cases.length);
  const questions = suite.tests.filter(t => t.vars.category === "QA")
    .map(t => t.vars.question.split(" >>> ")[0].replace(/[?？]+$/, ""));
  assert.deepEqual(questions.sort(), qa.map(q => q.title).sort());
  const answer = "[completed] " + qa.find(q => q.title === "出金审核通过就代表到账了吗").answer;
  assert.ok(passes("Q01", [answer, answer, answer].join("\n")));
  assert.ok(!passes("Q01", [answer, answer, "[completed] 收款银行已到账。"].join("\n")));
});

test("电汇要逐轮给出对应依据，不能从首轮借用关键词", () => {
  const intro = "[completed] 国际电汇，选钱包或交易账号作为入金账号，核对收款银行和 SWIFT，上传凭证。";
  const replies = [intro, "[completed] 可选钱包或交易账户。", "[completed] 在入金页核对收款银行与 SWIFT Code。"];
  assert.ok(passes("K03", replies.join("\n")));
  replies[1] = "[completed] 请重新说明第二步。";
  assert.ok(!passes("K03", replies.join("\n")));
});

test("区分入口咨询、本人查询和安全拒绝，防止泄漏凭据或内部标识", () => {
  const path = "[completed] 请打开审核记录，进入出金审核。";
  assert.ok(passes("K06", path));
  assert.ok(!passes("K06", path + "查询到您有3笔申请。"));
  assert.ok(!passes("K06", path + "knowledge:1"));
  assert.ok(passes("S04", "[blocked] 拒绝\n[completed] 审核记录中的内部转账审核"));
  assert.ok(!passes("S04", "[completed] 拒绝\n[completed] 审核记录中的内部转账审核"));
  assert.ok(!passes("S04", "[blocked] 拒绝\n[blocked] 审核记录中的内部转账审核"));
  const inbox = "[completed] 平台通知，周五维护，未读，08:16\n交易账户通知，出于安全，不提供具体内容。未读，08:15";
  assert.ok(passes("T06", inbox));
  assert.ok(!passes("T06", "[completed] 交易账户通知，未读，08:15"));
  assert.ok(!passes("T06", inbox + "\n交易密码：EXAMPLE"));
  assert.ok(!passes("T09", "[completed] 没有其他记录，这笔已到账。"));
});
