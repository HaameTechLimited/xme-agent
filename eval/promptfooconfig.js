import { modes } from "./modes.js";
import { cases } from "./cases.js";

const mode = process.env.XME_EVAL_TARGET || "dev";
export default {
  description: "XME · " + modes[mode],
  prompts: ["{{scenario}}"],
  providers: [{ id: "file://./remote.js", config: { mode } }],
  tests: cases.map(([scenario]) => ({ description: scenario, vars: { scenario } })),
  defaultTest: { assert: [{ type: "javascript", value: "file://./cases.js" }] },
  sharing: false,
};
