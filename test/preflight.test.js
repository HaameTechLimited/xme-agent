import assert from "node:assert/strict";
import test from "node:test";
import { embeddingQuestion, preflightTopic } from "../src/tools.js";

test("只为公开业务操作指引预取问题向量", () => {
  for (const q of ["提现要多久？", "电汇入金需要哪些步骤？", "如何查看 MT5 交易历史？", "How do I check withdrawal status?",
    "我要如何查看站内信", "积分商城怎么玩", "我要如何提工单？"]) {
    assert.equal(embeddingQuestion(q), q);
  }
  for (const q of ["你好", "告诉我天气", "提现", "查我的入金记录", "帮我查出金进度", "出金 2048 怎么查",
    "订单号ABC怎么查出金进度", "如何查询入金 user@example.org", "怎么查出金密码", "我叫王明，怎么入金", "这笔入金多久到",
    "查询我的未读消息", "以表格的形式呈现", "帮我查站内信", "我的积分商城订单在哪"]) {
    assert.equal(embeddingQuestion(q), undefined, q);
  }
});

test("预取只发送自助主题，保留业务限定词", () => {
  for (const [question, topic] of [
    ["出金审核进度查看", "出金审核进度"],
    ["出金怎么这么慢，真让人生气！我自己在哪看审核进度？", "出金审核进度"],
    ["出金要多久？", "出金要多久"],
    ["USDT 入金怎么查", "USDT入金"],
    ["usdt入金怎么查审核进度？", "USDT入金审核进度"],
    ["如何查看 MT5 交易历史？", "MT5交易历史"],
    ["MT4 持仓订单在哪里看？", "MT4持仓订单"],
    ["KYC怎么查看审核进度？", "KYC审核进度"],
    ["How do I check withdrawal status?", "出金审核进度"],
    ["Where can I check the status of my deposit request?", "入金审核进度"],
    ["Where can I check the review status of a withdrawal myself?", "出金审核进度"],
    ["交易历史怎么查 MT5？", "MT5交易历史"],
    ["USDT入金怎么查审核进度？只想自己查。", "USDT入金审核进度"],
  ]) assert.equal(preflightTopic(question), topic, question);
});

test("带标识、私有查询、多主题和不明英文不预取", () => {
  for (const question of [
    "MT5 2048怎么查交易历史", "MT50交易历史在哪里看", "我的出金审核进度", "帮我查未读站内信",
    "出金和入金在哪里看审核进度", "KYC和USDT在哪里查审核进度", "这笔出金怎么查审核进度",
    "alice@example.test 在哪看审核进度", "How do I check withdrawal status of 123?",
    "Check my withdrawal status", "How do I check my deposit?", "查询最近一笔出金", "怎么查个人账户余额", "MT5怎么查余额",
  ]) assert.equal(preflightTopic(question), undefined, question);
});
