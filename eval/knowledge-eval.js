import { writeFile } from "node:fs/promises";
import { report } from "./knowledge-report.js";
import searchConfig from "./knowledge-config.js";
import chatConfig from "./knowledge-chat.js";

const chat = process.argv[2] === "chat";
const config = chat ? chatConfig : searchConfig;
Object.assign(process.env, {
  PROMPTFOO_CONFIG_DIR: process.cwd() + "/.promptfoo", PROMPTFOO_DISABLE_SHARING: "true",
  PROMPTFOO_DISABLE_TELEMETRY: "true", PROMPTFOO_DISABLE_UPDATE: "true",
  PROMPTFOO_CACHE_ENABLED: "false", PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: "true",
});
const { evaluate } = await import("promptfoo");
const evaluation = await evaluate({ ...config, writeLatestResults: true }, config.evaluateOptions);
const { results } = await evaluation.toEvaluateSummary();
const summary = { id: evaluation.id, ...report(results, chat) };
const json = JSON.stringify(summary, null, 2);
console.log(json);
await writeFile(".promptfoo/" + evaluation.id + "-knowledge.json", json + "\n");
if (!results.length || results.some(r => !r.success)) process.exitCode = 1;
