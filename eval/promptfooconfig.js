import { cases } from "./cases.js";

export default {
  description: "XME · Remote · Dev",
  prompts: ["{{scenario}}"],
  providers: ["file://./remote.js"],
  tests: cases.map(([scenario]) => ({
    description: scenario,
    vars: { scenario },
    assert: [{ type: "javascript", value: "file://./cases.js" }],
  })),
  evaluateOptions: { maxConcurrency: 1, cache: false },
  sharing: false,
};
