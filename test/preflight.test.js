import assert from "node:assert/strict";
import test from "node:test";
import { createTurnTools, preflightQuery } from "../src/tools.js";

test("预取不依赖菜单或历史主题，保留本轮原意", () => {
  for (const q of ["如何领取周年礼券？", "MT5交易历史", "How do I redeem a voucher?", "那有手续费吗？"]) {
    assert.equal(preflightQuery(q), q);
  }
});

test("过短、过长和含个人标识的问题跳过预取", () => {
  for (const q of ["你好", "a".repeat(121), "我的出金", "查订单 123", "尾号 5678", "邮箱 user@example.org", "验证码是什么", "My account history"]) {
    assert.equal(preflightQuery(q), undefined);
  }
});

test("只有成功读取且标题匹配的问答才标记为精确 QA", async () => {
  const page = { ref: "knowledge:1", title: "什么是 KYC", excerpt: "客户身份认证", offset: 0, nextOffset: null };
  const config = { platform: {}, tenant: { knowledgeEnabled: true } };
  const load = async result => {
    const { knowledge } = createTurnTools({ config, readKnowledge: async () => result });
    await knowledge.loadQa(page.ref, "什么是 KYC？");
    return knowledge.prefetched;
  };
  assert.deepEqual(await load(page), { ...page, source: "exact_qa" });
  assert.equal(await load({ error: "knowledge_not_found" }), undefined);
  assert.equal(await load({ ...page, title: "如何认证" }), undefined);

  const { knowledge } = createTurnTools({ config });
  knowledge.usePassage(page);
  assert.deepEqual(knowledge.prefetched, { ...page, source: "preflight" });
});
