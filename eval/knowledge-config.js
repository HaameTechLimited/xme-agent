import { cases } from "./knowledge-cases.js";

export default {
  description: "XME · 多语言知识库检索",
  prompts: ["{{question}}"],
  providers: ["file://./knowledge-search.js"],
  tests: cases.map(vars => ({
    description: vars.language + " · " + (vars.expected || "无关问题"),
    vars,
    assert: [vars.expected ? { type: "contains", value: vars.expected } : { type: "equals", value: "empty" }],
  })),
  evaluateOptions: { maxConcurrency: 1, cache: false },
  sharing: false,
};
