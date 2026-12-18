import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import pino from "pino";
import { defaults } from "./config/defaults.js";
import { loadEnvironment, loggingConfig } from "./config/index.js";
import { errorCode, RequestError } from "./errors.js";
import { createLogstash } from "./logstash.js";

const context = new AsyncLocalStorage();
export let log = pino({ enabled: false });

export function configureLogging(env = loadEnvironment(), output = process.stdout) {
  const { profile, level, destination } = loggingConfig(env);
  const options = {
    base: { service: "xme-agent", env: profile },
    level,
    messageKey: "message",
    timestamp: () => ',"@timestamp":"' + new Date().toISOString() + '"',
    formatters: { level: (level) => ({ level: level.toUpperCase() }) },
  };
  const invalidLevel = options.level !== "silent" && !Object.hasOwn(pino.levels.values, options.level);
  if (invalidLevel) options.level = defaults.logLevel;
  const consoleLog = pino(options, output);
  if (invalidLevel) consoleLog.warn({ event: "logging.invalid_level" }, `Invalid LOG_LEVEL, using ${defaults.logLevel}`);
  const collector = destination && createLogstash(destination, consoleLog.warn.bind(consoleLog));
  log = pino({ ...options, mixin() {
    const state = context.getStore();
    return state ? { ...state.fields, event_seq: ++state.sequence } : {};
  } }, {
    write(line) {
      output.write(line);
      if (collector) collector.write(line);
    },
  });
  return async () => {
    if (collector) await collector.close();
  };
}

export function withTrace(incoming, callback, fields = {}) {
  const trace = /^[a-f0-9]{32}$/.test(incoming) ? incoming : randomUUID().replaceAll("-", "");
  return context.run({
    fields: { ...fields, trace_id: trace },
    sequence: 0,
    totals: {
      guard_calls: 0, reasoning_calls: 0, compaction_calls: 0, tool_calls: 0, verification_calls: 0,
      knowledge_preflights: 0, knowledge_searches: 0, knowledge_reads: 0,
      input_tokens: 0, output_tokens: 0, missing_usage_calls: 0, charged_calls: 0, charged_credits: 0,
    },
  }, callback);
}

export function traceId() {
  return context.getStore()?.fields.trace_id;
}

export function traceSummary() {
  return { ...context.getStore()?.totals };
}

export async function measurePhase(field, run) {
  const totals = context.getStore()?.totals;
  const start = performance.now();
  try {
    return await run();
  } finally {
    if (totals) totals[field] = (totals[field] ?? 0) + Math.round(performance.now() - start);
  }
}

export function beginModel(stage) {
  const totals = context.getStore()?.totals;
  if (totals) return ++totals[stage + "_calls"];
}

const knowledgeCounters = { search: "knowledge_searches", read: "knowledge_reads", preflight: "knowledge_preflights" };

export function beginKnowledge(operation) {
  const totals = context.getStore()?.totals;
  if (totals) totals[knowledgeCounters[operation]]++;
}

export function beginTool(verification) {
  const totals = context.getStore()?.totals;
  if (!totals) return {};
  return { tool_seq: ++totals[verification ? "verification_calls" : "tool_calls"],
    round: verification ? undefined : totals.reasoning_calls };
}

// Pi 校验错误中包含完整入参。仅按 SDK 固定前缀分类，禁止直接输出错误消息。
function toolFailure(event, cancelled) {
  const text = event.result.content[0]?.text;
  if (cancelled || text === "Operation aborted") return ["cancelled", "request_interrupted"];
  if (/^(?:Validation failed|Invalid arguments) for tool "/.test(text)) return ["validation_failed", "invalid_arguments"];
  if (event.durationMs === undefined) return ["skipped", "tool_not_executed"];
  if (["knowledge_unavailable", "crm_unavailable", "crm_access_denied", "account_access_denied"].includes(text)) {
    return ["upstream_failed", text];
  }
  return ["failed", "tool_failed"];
}

// Pi 的工具调用与 CRM HTTP 请求分别统计，合并、复用和参数校验不会发起 HTTP。
export function logToolExecution(event, name, cancelled) {
  const fields = {
    tool_name: name, round: context.getStore()?.totals.reasoning_calls,
    tool_call_id: createHash("sha256").update(event.toolCallId).digest("hex").slice(0, 16),
  };
  if (event.type === "tool_execution_start") {
    log.debug({ event: "tool.execution_started", ...fields }, "Pi tool started");
    return;
  }
  const { executionStatus = "success", errorCode, keywordCount, hitCount } = event.result.details ?? {};
  const [status, code] = event.isError ? toolFailure(event, cancelled) : [executionStatus, errorCode];
  // 中断或未归类的运行时错误可能发生在 HTTP 前后，无法确定时留空。
  const upstream = ["failed", "cancelled"].includes(status) && event.durationMs != null ? undefined
    : ["success", "empty", "upstream_failed"].includes(status) || code === "invalid_request";
  log[code ? "warn" : "info"]({
    event: "tool.execution_completed", ...fields, execution_status: status, error_code: code,
    upstream_called: upstream,
    duration_ms: event.durationMs ?? 0, keyword_count: keywordCount, hit_count: hitCount,
  }, "Pi tool completed");
}

export function recordTokens({ inputTokens, outputTokens }) {
  const totals = context.getStore()?.totals;
  if (!totals) return;
  totals.input_tokens += inputTokens ?? 0;
  totals.output_tokens += outputTokens ?? 0;
  if (inputTokens == null || outputTokens == null) totals.missing_usage_calls++;
}

// Observability only. The SaaS ledger remains authoritative for decimal charges.
export function recordCharge(amountUsd) {
  const totals = context.getStore()?.totals;
  if (!totals) return;
  totals.charged_calls++;
  totals.charged_credits = Number((totals.charged_credits + Number(amountUsd) * 100).toPrecision(15));
}

export function bindTurn(turn) {
  const fields = context.getStore()?.fields;
  if (!fields) return;
  fields.request_id = turn.id;
  fields.conversation_id = turn.conversationId;
}

export function failureFields(error) {
  const fields = { error_code: errorCode(error) };
  if (!(error instanceof RequestError)) {
    // Driver and provider errors can embed SQL, prompts, tokens or response bodies.
    const stack = String(error?.stack ?? "").split("\n").slice(1);
    const frames = stack.filter((line) => /^\s+at /.test(line))
      .map((line) => line.match(/\/src\/[\w.-]+\.js:\d+:\d+\)?$/)?.[0]).filter(Boolean);
    if (frames.length) fields.stack_trace = frames.slice(0, 10).join("\n");
  }
  return fields;
}
