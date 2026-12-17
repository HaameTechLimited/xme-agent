import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import pino from "pino";
import { errorCode, RequestError } from "./errors.js";
import { createLogstash } from "./logstash.js";

const context = new AsyncLocalStorage();
export let log = pino({ enabled: false });

export function configureLogging(env = process.env, output = process.stdout) {
  const options = {
    base: { service: "xme-agent", env: env.APP_ENV || env.NODE_ENV || "local" },
    level: env.LOG_LEVEL?.trim().toLowerCase() || "info",
    messageKey: "message",
    timestamp: () => ',"@timestamp":"' + new Date().toISOString() + '"',
    formatters: { level: (level) => ({ level: level.toUpperCase() }) },
  };
  const invalidLevel = options.level !== "silent" && !Object.hasOwn(pino.levels.values, options.level);
  if (invalidLevel) options.level = "info";
  const consoleLog = pino(options, output);
  if (invalidLevel) consoleLog.warn({ event: "logging.invalid_level" }, "Invalid LOG_LEVEL, using info");
  const destination = env.HCS_LOGSTASH_DESTINATION?.trim();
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
    if (totals) totals[field] = Math.round(performance.now() - start);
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
