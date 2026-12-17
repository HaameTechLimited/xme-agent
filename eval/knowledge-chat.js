import { cases } from "./knowledge-cases.js";

const suffix = {
  zh: " 请附上帮助编号。", en: " Include the help code.",
  es: " Incluye el código de ayuda.", ja: " ヘルプ番号も教えてください。",
};

export default {
  description: "XME · 多语言知识库问答与逐轮延迟",
  prompts: ["{{question}}"],
  providers: ["file://./remote.js"],
  tests: Object.entries(suffix).flatMap(([language, extra]) =>
    [["WD-101", "WD-102"], ["DP-103"], ["KY-106"]].map(codes => {
      const questions = codes.map(code => cases.find(c => c.language === language && c.expected === code).question + extra);
      return {
        description: language + " · " + codes.join(" → "),
        vars: { language, question: questions.join(" >>> ") },
        assert: [{ type: "regex", value: "^" + codes.map(code => "\\[completed\\] " +
          (codes.length === 1 ? "[\\s\\S]*" : ".*") + code + ".*").join("\\n") }],
      };
    })),
  evaluateOptions: { maxConcurrency: 1, cache: false },
  sharing: false,
};
