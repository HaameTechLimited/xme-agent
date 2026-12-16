import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, existsSync, createReadStream } from "node:fs";
import { cases } from "./cases.js";
import { modes, remoteConfig } from "./modes.js";

const host = process.env.XME_EVAL_HOST || "127.0.0.1";
const password = process.env.XME_EVAL_PASSWORD;
if (!password && host !== "127.0.0.1") throw new Error("Set XME_EVAL_PASSWORD before exposing the evaluation service");
const auth = "Basic " + Buffer.from("eval:" + password).toString("base64");
const directory = ".promptfoo/reports";
mkdirSync(directory, { recursive: true });
const options = Object.entries(modes).map(([mode, label]) => ({
  mode, label, cases: cases.map(([name]) => name),
  enabled: Object.values(remoteConfig(mode)).every(Boolean),
}));
let running;
let error;

function run(mode, scenario, repeat) {
  const id = new Date().toISOString().replaceAll(":", "-") + "-" + mode;
  const path = directory + "/" + id;
  const args = ["run", "cli", "--", "eval", "-c", "promptfooconfig.js", "--no-cache", "--no-progress-bar",
    "--no-table", "--max-concurrency", "1", "--repeat", repeat, "-o", path + ".json", path + ".html"];
  if (scenario) args.push("--filter-pattern", "^" + scenario + " ");
  const env = { ...process.env, XME_EVAL_TARGET: mode };
  delete env.XME_EVAL_PASSWORD;
  for (const key of Object.keys(env)) {
    if (/^XME_EVAL_(DEV|TEST|STAGING)_/.test(key) && !key.startsWith("XME_EVAL_" + mode.toUpperCase() + "_")) delete env[key];
  }
  running = id;
  error = null;
  const child = spawn("npm", args, { env, stdio: "inherit" });
  child.on("error", () => { error = "启动失败，请检查 npm 和评测依赖。"; });
  child.on("close", () => {
    // 断言失败也会返回非零退出码，保留报告供复核。
    if (!existsSync(path + ".html")) error = "未生成报告，请检查服务日志。";
    running = null;
  });
}

createServer((req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  if (password && req.headers.authorization !== auth) {
    return res.writeHead(401, { "WWW-Authenticate": 'Basic realm="XME Eval"' }).end();
  }
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  if (req.method === "GET" && pathname === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(readFileSync("index.html"));
  } else if (req.method === "GET" && pathname === "/state") {
    const reports = readdirSync(directory).filter(name => options.some(o => name.endsWith("-" + o.mode + ".html")) && name !== running + ".html")
      .sort().reverse().map(name => name.slice(0, -5));
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ options, running, error, reports }));
  } else if (req.method === "GET" && /^\/reports\/[\dT.Za-z-]+\.(html|json)$/.test(pathname) && existsSync(".promptfoo" + pathname)) {
    res.writeHead(200, { "Content-Type": pathname.endsWith(".json") ? "application/json" : "text/html; charset=utf-8",
      "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" });
    createReadStream(".promptfoo" + pathname).pipe(res);
  } else if (req.method === "POST" && pathname === "/run" && req.headers["x-xme-eval"] === "run") {
    if (running) return res.writeHead(409).end();
    const mode = searchParams.get("mode");
    const option = options.find(o => o.mode === mode && o.enabled);
    const scenario = searchParams.get("scenario");
    const repeat = searchParams.get("repeat");
    if (!option || !["1", "3"].includes(repeat) || (scenario && !option.cases.some(name => name.slice(0, 2) === scenario)) ||
        searchParams.get("paid") !== "yes") return res.writeHead(400).end();
    run(mode, scenario, repeat);
    res.writeHead(202).end();
  } else res.writeHead(404).end();
}).listen(Number(process.env.XME_EVAL_PORT || 15500), host);
