import assert from "node:assert/strict";
import test from "node:test";
import { preflightQuery } from "../src/tools.js";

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
