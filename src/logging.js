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
  log = pino({ ...options, mixin: () => ({ ...context.getStore() }) }, {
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
  return context.run({ ...fields, trace_id: trace }, callback);
}

export function traceId() {
  return context.getStore()?.trace_id;
}

export function bindTurn(turn) {
  const fields = context.getStore();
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
