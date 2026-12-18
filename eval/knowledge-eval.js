import { writeFile } from "node:fs/promises";
import { report } from "./knowledge-report.js";
import searchConfig from "./knowledge-config.js";
import chatConfig from "./knowledge-chat.js";
import retrieval from "./crm-retrieval.js";
import availability, { business, conciseAccounts } from "./availability.js";

const mode = process.argv[2] ?? "search";
const config = { search: searchConfig, chat: chatConfig, availability, business, retrieval }[mode];
const customerSuite = ["availability", "business", "retrieval"].includes(mode);
const chat = mode !== "search" && mode !== "retrieval";
const ids = process.argv.slice(3);
if (customerSuite && ids.length) {
  if (mode === "business" && ids.includes("T10")) config.tests.push(await conciseAccounts());
  const cases = new Map(config.tests.map(test => [test.description.split(" ")[0], test]));
  config.tests = ids.map(id => {
    if (!cases.has(id)) throw new Error("未知用例 " + id);
    return cases.get(id);
  });
}
Object.assign(process.env, {
  PROMPTFOO_CONFIG_DIR: process.cwd() + "/.promptfoo", PROMPTFOO_DISABLE_SHARING: "true",
  PROMPTFOO_DISABLE_TELEMETRY: "true", PROMPTFOO_DISABLE_UPDATE: "true",
  PROMPTFOO_CACHE_ENABLED: "false", PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: "true",
});
const { evaluate } = await import("promptfoo");
const evaluation = await evaluate({ ...config, writeLatestResults: true }, config.evaluateOptions);
const { results } = await evaluation.toEvaluateSummary();
const summary = { id: evaluation.id, ...report(results, chat, customerSuite ? "category" : "language") };
if (customerSuite) {
  summary.failed = results.filter(r => !r.success).map(r => ({
    case: r.testCase.description,
    ...(chat ? { requests: r.response?.metadata?.turns?.map(t => t.requestId) ?? [] } : { ranks: r.response?.metadata?.codes }),
  }));
}
const json = JSON.stringify(summary, null, 2);
console.log(json);
await writeFile(".promptfoo/" + evaluation.id + "-" + (customerSuite ? mode : "knowledge") + ".json", json + "\n");
if (!results.length || results.some(r => !r.success)) process.exitCode = 1;
