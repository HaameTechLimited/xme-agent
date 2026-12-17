import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import config from "./crm-retrieval.js";
import KnowledgeSearch from "./knowledge-search.js";

test("检索基线中的每个预期章节和问答均能定位到唯一语料", () => {
  const dir = new URL("./crm-knowledge/documents/", import.meta.url);
  const labels = JSON.parse(readFileSync(new URL("./crm-knowledge/qa.json", import.meta.url))).map(qa => qa.title);
  for (const file of readdirSync(dir).filter(f => f.endsWith(".md"))) {
    const text = readFileSync(new URL(file, dir), "utf8");
    for (const [, title] of text.matchAll(/^## (.+)$/gm)) labels.push(title);
  }
  assert.equal(labels.length, new Set(labels).size);
  for (const { vars } of config.tests) {
    assert.ok(vars.question.length <= 120);
    if (vars.expected) {
      for (const label of vars.sections.split("|")) assert.ok(labels.includes(label), label);
    }
  }
});

test("业务语料按章节和 QA 题名定位，不允许同文档错误段落通过，不输出正文", async t => {
  const env = { XME_EVAL_CRM_URL: "http://crm.invalid", XME_EVAL_CRM_TOKEN: "fixture",
    XME_EVAL_TENANT_CODE: "0018", XME_EVAL_DEV_CUSTOMER_ID: "fixture" };
  t.mock.property(process, "env", { ...process.env, ...env });
  t.mock.method(globalThis, "fetch", async () => Response.json([
    { title: "出金审核与到账", excerpt: "## 出金审核进度\n其他内容提到出金审核通过但未到账。" },
    { title: "出金审核与到账", excerpt: "## 出金审核通过但未到账\r\n私有内容" },
    { title: "出金审核通过就代表到账了吗", excerpt: "私有内容" },
  ]));
  const provider = new KnowledgeSearch();
  const result = await provider.callApi("到账", { vars: { sections: "出金审核通过但未到账|出金审核通过就代表到账了吗" } });
  assert.equal(result.output, "miss hit hit");
  assert.doesNotMatch(JSON.stringify(result), /私有内容/);
});
