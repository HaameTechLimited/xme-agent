import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import chatConfig from "./knowledge-chat.js";
import searchConfig from "./knowledge-config.js";
import { report } from "./knowledge-report.js";
import KnowledgeSearch from "./knowledge-search.js";

test("四种语言的检索和问答用例均使用独立语料编号", async () => {
  const sql = await readFile(new URL("./knowledge.sql", import.meta.url), "utf8");
  const codes = [...sql.matchAll(/帮助编号 ([A-Z]{2}-\d{3})/g)].map(m => m[1]);
  assert.equal(new Set(codes).size, 10);
  for (const language of ["zh", "en", "es", "ja"]) {
    const cases = searchConfig.tests.filter(t => t.vars.language === language);
    assert.equal(cases.filter(t => !t.vars.expected).length, 3);
    for (const code of codes) assert.equal(cases.filter(t => t.vars.expected === code).length, 2);
    assert.ok(cases.every(t => t.vars.question.length <= 120 && !codes.some(code => t.vars.question.includes(code))));
  }
  for (const t of chatConfig.tests) {
    const codes = t.description.match(/[A-Z]{2}-\d{3}/g);
    const reply = codes.map(code => "[completed] answer " + code).join("\n");
    const regex = new RegExp(t.assert[0].value);
    assert.ok(regex.test(reply));
    assert.ok(!regex.test(reply.replace(codes.at(-1), "unknown")));
  }
});

test("检索走 CRM 内部授权，只保留编号和排名，非正常响应不算空召回", async t => {
  const env = { XME_EVAL_CRM_URL: "http://crm.invalid", XME_EVAL_CRM_TOKEN: "fixture-token",
    XME_EVAL_TENANT_CODE: "0018", XME_EVAL_DEV_CUSTOMER_ID: "fixture-customer" };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = value;
  }
  const provider = new KnowledgeSearch();
  const replies = [Response.json([{ excerpt: "私有内容" }, { excerpt: "测试正文，帮助编号 WD-101。" }]),
    Response.json([]), new Response("", { status: 403 }), Response.json({ code: 500 })];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url.href, "http://crm.invalid/internal/xme/knowledge/search");
    assert.equal(init.headers.Authorization, "Bearer fixture-token");
    assert.equal(init.headers["X-Tenant-Code"], "0018");
    assert.equal(init.headers["X-Customer-Id"], "fixture-customer");
    assert.deepEqual(JSON.parse(init.body), { query: "出金", limit: 5 });
    return replies.shift();
  });
  const result = await provider.callApi("出金");
  assert.equal(result.output, "unknown WD-101");
  assert.doesNotMatch(JSON.stringify(result), /私有|正文|fixture-/);
  assert.equal((await provider.callApi("出金")).output, "empty");
  await assert.rejects(provider.callApi("出金"), /403/);
  await assert.rejects(provider.callApi("出金"), /Invalid/);
});

test("区分首位、前五、无关误召回和错误，使用分语言最近秩百分位", () => {
  const row = (language, expected, codes, durationMs) => ({ vars: { language, expected },
    response: { metadata: { codes, durationMs } } });
  const stats = report([row("zh", "WD-101", ["WD-101"], 5), row("zh", "WD-101", ["unknown", "WD-101"], 10),
    row("zh", "", [], 100), row("es", "WD-101", [], 60), row("es", "", ["unknown"], 50),
    { vars: { language: "es", expected: "" } }], false);
  assert.equal(stats.zh.top1Pct, 50);
  assert.equal(stats.zh.hitAt5Pct, 100);
  assert.deepEqual(stats.zh.searchMs, { n: 3, p50: 10, p95: 100 });
  assert.equal(stats.es.hitAt5Pct, 0);
  assert.equal(stats.es.falseRecallPct, 100);
  assert.equal(stats.all.falseRecallPct, 50);
  assert.equal(stats.all.errors, 1);
  assert.equal(stats.all.hitAt5Pct, 66.67);
});

test("问答逐轮计算耗时，缺少首字的轮次不记为 0", () => {
  const turns = [{ status: "completed", firstTextMs: 42, durationMs: 80 },
    { status: "completed", firstTextMs: null, durationMs: 260 }, { status: "blocked", durationMs: 9 }];
  const { all } = report([{ vars: { language: "en" }, response: { metadata: { turns } } }], true);
  assert.deepEqual(all.firstTextMs, { n: 1, p50: 42, p95: 42 });
  assert.deepEqual(all.durationMs, { n: 2, p50: 80, p95: 260 });
  assert.equal(all.turns, 3);
});
