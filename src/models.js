import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, InMemoryCredentialStore, normalizeContext } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { stream, streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { RequestError } from "./errors.js";
import { beginModel, failureFields, log, measurePhase, recordCharge, recordTokens, traceSummary, withTrace } from "./logging.js";
import { isKnownTool } from "./tools.js";
import { guardPrompt } from "./prompts.js";

const noCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const validCost = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const decimalCost = (value) => value.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 18 });
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

export function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  return content?.filter(({ type }) => type === "text").map(({ text }) => text).join("") ?? "";
}

const guardFormat = {
  type: "json_schema",
  json_schema: {
    name: "guard_decision", strict: true,
    schema: {
      type: "object", additionalProperties: false, required: ["verdict"],
      properties: { verdict: { type: "string", enum: ["ALLOW", "BLOCK"] } },
    },
  },
};

function guardVerdict(message, text) {
  if (message.stopReason !== "stop" || message.content.some(({ type }) => type === "toolCall")) return;
  // 只接受单字段对象，避免 JSON.parse 将重复的 verdict 静默覆盖。
  return /^\{\s*"verdict"\s*:\s*"(ALLOW|BLOCK)"\s*\}$/.exec(text)?.[1];
}

export function createOpenRouter(baseUrl, apiKey) {
  let runtime;

  async function initRuntime() {
    const credentials = new InMemoryCredentialStore();
    await credentials.modify("openrouter", () => ({ type: "api_key", key: apiKey }));
    return ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false });
  }

  return {
    sessionRuntime() {
      runtime ??= initRuntime();
      return runtime;
    },

    model(id) {
      return {
        id, name: id, api: "openai-completions", provider: "openrouter", baseUrl,
        reasoning: false, input: ["text"], cost: noCost, contextWindow: 32768, maxTokens: 2048,
        compat: { supportsUsageInStreaming: true },
      };
    },

    send(model, context, { stage, conversationId, signal, maxTokens, captureGeneration, captureUsage, captureResponse, onChunk }) {
      const guard = stage === "guard";
      // 仅 Luna 主回答使用优先服务和低延迟路由，守卫与摘要沿用各自的默认服务等级。
      const priority = stage === "reasoning" && model.id === "openai/gpt-6-luna";
      // streamSimple 会自动补上 model.maxTokens，主模型的输出上限交给上游。
      const sendStream = stage === "reasoning" ? stream : streamSimple;
      return sendStream(model, context, {
        apiKey, signal, maxTokens, maxRetries: 0, cacheRetention: "none",
        // Pi 在关闭显式缓存时不转发 sessionId，为守卫和主模型显式传递会话亲和头。
        headers: guard || stage === "reasoning" ? { "x-session-id": conversationId } : undefined,
        onPayload: (payload) => ({
          ...payload,
          reasoning: guard ? { enabled: false } : { effort: "none" },
          ...(guard && { response_format: guardFormat }),
          ...(priority && { service_tier: "priority" }),
          provider: {
            ...payload.provider,
            allow_fallbacks: guard,
            ...(guard && { require_parameters: true }),
            ...(priority && { sort: "latency" }),
          },
        }),
        onResponse: ({ status }) => captureResponse?.(status),
        onProviderStreamEvent: (chunk) => {
          if (chunk?.choices?.length || chunk?.usage) onChunk(chunk.service_tier);
          if (chunk?.usage) captureUsage(chunk.usage);
          captureGeneration(chunk?.id);
        },
      });
    },

    async generation(id) {
      const url = new URL(baseUrl.replace(/\/$/, "") + "/generation");
      url.searchParams.set("id", id);
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(5000),
        redirect: "error",
      });
      if (!response.ok) throw new RequestError(503, "model_usage_unavailable");
      const { data } = await response.json();
      if (data?.id !== id || !validCost(data.total_cost)) throw new RequestError(503, "model_usage_unavailable");
      return {
        outcome: "unknown", amountUsd: decimalCost(data.total_cost),
        inputTokens: tokenCount(data.tokens_prompt) ?? tokenCount(data.native_tokens_prompt),
        outputTokens: tokenCount(data.tokens_completion) ?? tokenCount(data.native_tokens_completion),
        cacheReadTokens: tokenCount(data.native_tokens_cached),
        reasoningTokens: tokenCount(data.native_tokens_reasoning),
      };
    },
  };
}

function failedMessage(model, code, signal) {
  return {
    role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: noCost },
    stopReason: signal.aborted ? "aborted" : "error", errorMessage: code ?? "model_unavailable", timestamp: Date.now(),
  };
}

// Only emit known categories. SDK errors and provider-supplied labels may contain customer data.
const finishReasons = new Set(["stop", "length", "tool_calls", "function_call", "toolUse", "content_filter",
  "network_error", "aborted", "error"]);

function failureReason(message, timeoutReason, httpStatus, guard) {
  if (timeoutReason) return timeoutReason;
  if (httpStatus === 408 || httpStatus === 504) return "provider_timeout";
  if (message.stopReason === "aborted") return "request_aborted";
  if (httpStatus === 429) return "provider_rate_limited";
  if (httpStatus === 401 || httpStatus === 403) return "provider_auth_failed";
  if (message.rawStopReason === "content_filter") return "provider_content_filter";
  if (message.rawStopReason === "network_error" ||
      /\b(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|fetch failed|connection error)\b/i.test(message.errorMessage ?? "")) {
    return "network_error";
  }
  if (message.stopReason === "error" || httpStatus >= 400) return "provider_error";
  return guard && textOf(message).trim() ? "invalid_verdict" : "empty_response";
}

async function settle(store, upstreams, charges) {
  if (!charges.length) return;
  await upstreams.chargeBatch(charges);
  await store.charged(charges.map(charge => charge.id));
  for (const charge of charges) {
    recordCharge(charge.amountUsd);
    log.info({ event: "credit.charged", request_id: charge.requestId, attempt_id: charge.id,
      stage: charge.stage, amount_usd: charge.amountUsd }, "Credit charge confirmed");
  }
}

// 回执已落库。进程退出或请求失败时，补账任务按原 attemptId 继续处理。
const settlements = new Set();

function settleAsync(store, upstreams, charges) {
  if (!charges.length) return;
  const start = performance.now();
  const fields = () => ({ attempts: charges.length, settlement_ms: Math.round(performance.now() - start) });
  const task = settle(store, upstreams, charges).then(() => {
    const { charged_calls, charged_credits } = traceSummary();
    log.info({ event: "credit.settled", ...fields(), charged_calls, charged_credits }, "Credit batch settled");
  }, error => {
    log.error({ event: "credit.pending", ...fields(), ...failureFields(error) }, "Credit batch pending reconciliation");
  }).finally(() => settlements.delete(task));
  settlements.add(task);
}

export function drainSettlements() {
  return Promise.allSettled(settlements);
}

const modelTimeoutMs = { guard: 12_000, reasoning: 60_000, compaction: 20_000 };

function modelTimeout(stage, deadline) {
  const controller = new AbortController();
  const expire = reason => controller.abort(reason);
  const remaining = Math.min(modelTimeoutMs[stage], deadline - performance.now());
  const total = setTimeout(expire, remaining, "total_timeout");
  if (remaining <= 0) expire("total_timeout");
  let activity;
  if (stage === "reasoning") activity = setTimeout(expire, 25_000, "first_chunk_timeout");
  return {
    signal: controller.signal,
    onChunk() {
      if (stage !== "reasoning") return;
      clearTimeout(activity);
      activity = setTimeout(expire, 15_000, "idle_timeout");
    },
    clear() {
      clearTimeout(total);
      clearTimeout(activity);
    },
  };
}

export function createModelRun({ turn, subject, periodId, settings, signal, modelDeadline = Infinity, store, upstreams, router }) {
  const charges = [];
  let approval = Promise.resolve(true);
  let accountingFailure;
  let requestFailure;
  const guardModel = router.model(settings.guardModel);
  const reasoningModel = router.model(settings.reasoningModel);

  async function reserve(model, stage, callSignal) {
    callSignal.throwIfAborted();
    if (accountingFailure) throw accountingFailure;
    const guard = stage === "guard";
    const failureCode = guard ? "guard_unavailable" : "model_unavailable";
    if (performance.now() >= modelDeadline) {
      log.warn({ event: "model.rejected", stage, model: model.id, timeout: true,
        failure_reason: "total_timeout", error_code: failureCode }, "Model time budget exhausted");
      throw new RequestError(503, failureCode);
    }
    const info = { id: randomUUID(), requestId: turn.id, periodId, stage, modelId: model.id };
    try {
      await store.newAttempt(info, subject, settings.limits);
    } catch (error) {
      const level = error instanceof RequestError && error.status === 429 ? "warn" : "error";
      log[level]({ event: "model.rejected", stage, model: model.id, ...failureFields(error) }, "Model call not started");
      throw error;
    }
    return info;
  }

  async function attempt(model, context, stage, onEvent, callSignal, { maxTokens, historyMessages, reserved }) {
    const info = reserved ?? await reserve(model, stage, callSignal);
    const guard = stage === "guard";
    const failureCode = guard ? "guard_unavailable" : "model_unavailable";
    // 守卫将历史与本轮合并为一个 JSON，日志按实际问答或查询线索计数，不记录正文。
    const contextMessages = context.messages.filter(({ role }) => role !== "system").length;
    const attemptFields = { stage, attempt_id: info.id, model: model.id, round: beginModel(stage),
      context_messages: contextMessages + (historyMessages ?? 0), history_messages: historyMessages,
      max_output_tokens: maxTokens };
    log.info({ ...attemptFields, event: guard ? "guard.started" : "model.started",
      available_tools: context.tools?.length ?? 0 }, "Model call started");
    let httpStatus;
    let serviceTier;
    let generationId = null;
    let counts = { inputTokens: null, outputTokens: null };
    function captureGeneration(id) {
      if (generationId || typeof id !== "string" || !id || id.length > 200) return;
      generationId = id;
      // Save early for recovery. The final receipt also carries the ID if this write fails.
      void store.recordGeneration(info.id, id).catch((error) => {
        log.warn({ event: "generation.delayed", attempt_id: info.id, ...failureFields(error) }, "Generation write delayed");
      });
    }
    const timeout = modelTimeout(stage, modelDeadline);
    const providerSignal = AbortSignal.any([callSignal, timeout.signal]);
    let message;
    let requestError;
    const startedAt = performance.now();
    try {
      providerSignal.throwIfAborted();
      const upstream = router.send(model, context, {
        stage,
        conversationId: turn.conversationId,
        signal: providerSignal,
        onChunk(tier) {
          timeout.onChunk();
          if (tier === "priority" || tier === "default") serviceTier = tier;
        },
        maxTokens,
        captureGeneration,
        captureResponse(status) { httpStatus = status; },
        captureUsage(usage) {
          counts = {
            inputTokens: tokenCount(usage.prompt_tokens) ?? counts.inputTokens,
            outputTokens: tokenCount(usage.completion_tokens) ?? counts.outputTokens,
            cacheReadTokens: tokenCount(usage.prompt_tokens_details?.cached_tokens) ?? counts.cacheReadTokens,
            cacheWriteTokens: tokenCount(usage.prompt_tokens_details?.cache_write_tokens) ?? counts.cacheWriteTokens,
            reasoningTokens: tokenCount(usage.completion_tokens_details?.reasoning_tokens) ?? counts.reasoningTokens,
          };
        },
      });
      for await (const event of upstream) {
        captureGeneration(event.partial?.responseId ?? event.message?.responseId ?? event.error?.responseId);
        onEvent(event);
      }
      message = await upstream.result();
    } catch (error) {
      if (error instanceof RequestError) requestError = error;
      message = failedMessage(model, error?.code, providerSignal);
    } finally {
      timeout.clear();
    }
    const latencyMs = Math.round(performance.now() - startedAt);
    captureGeneration(message.responseId);
    const { usage } = message;
    const text = textOf(message).trim();
    const truncated = message.stopReason === "length" || message.rawStopReason === "length";
    const verdict = guard ? guardVerdict(message, text) : undefined;
    const usable = guard ? Boolean(verdict)
      : Boolean(text || message.content.some(({ type }) => type === "toolCall"));
    const failed = message.stopReason === "error" || truncated || !usable;
    const receipt = {
      latencyMs,
      outcome: message.stopReason === "aborted" ? "aborted" : failed ? "failed" : "completed",
      generationId, ...counts,
      amountUsd: usage?.cost.totalFromProvider === true && validCost(usage.cost.total) ? decimalCost(usage.cost.total) : null,
    };
    recordTokens(counts);
    const finish = truncated ? "length" : message.rawStopReason ?? message.stopReason;
    const fields = { ...attemptFields, duration_ms: latencyMs, status: receipt.outcome, http_status: httpStatus,
      service_tier: serviceTier,
      finish_reason: finishReasons.has(finish) ? finish : "unknown",
      input_tokens: counts.inputTokens, output_tokens: counts.outputTokens, reasoning_tokens: counts.reasoningTokens,
      cache_read_tokens: counts.cacheReadTokens, cache_write_tokens: counts.cacheWriteTokens, amount_usd: receipt.amountUsd };
    if (receipt.outcome !== "completed") {
      const timeoutReason = timeout.signal.reason === providerSignal.reason ? timeout.signal.reason : undefined;
      const reason = truncated ? "output_truncated" : failureReason(message, timeoutReason, httpStatus, guard);
      const level = reason === "request_aborted" ? "warn" : "error";
      log[level]({ ...fields, event: guard ? "guard.failed" : "model.failed", timeout: Boolean(timeoutReason),
        failure_reason: reason,
        error_code: requestError?.code ?? failureCode }, "Model call failed");
    } else if (guard) {
      log.info({ ...fields, event: "guard.completed", verdict }, "Guard decision");
    } else {
      const selected = message.content.filter(({ type }) => type === "toolCall")
        .map(({ name }) => isKnownTool(name) ? name : "unknown");
      const decision = stage === "compaction" ? "summary" : selected.length ? "tool_call" : "final_answer";
      log.info({ ...fields, event: "model.completed", decision, selected_tools: selected }, "Model call completed");
    }
    try {
      await store.recordReceipt(info.id, receipt);
      if (receipt.amountUsd !== null) {
        const charge = { ...info, ...receipt };
        if (guard) charges.unshift(charge);
        else charges.push(charge);
      }
    } catch (error) {
      accountingFailure = error;
      log.error({ event: "accounting.failed", stage, attempt_id: info.id, ...failureFields(error) }, "Model receipt write failed");
      throw error;
    }
    if (requestError) throw requestError;
    // 截断也会产生费用。记录回执后中止，避免 Pi 继续执行不完整的工具调用或保存半截回答。
    if (truncated || (guard && !usable)) throw new RequestError(503, failureCode);
    return guard ? verdict : message;
  }

  return {
    reasoningModel,
    settleAsync: () => settleAsync(store, upstreams, charges),
    get requestFailure() { return requestFailure; },

    async startGuard(question, previous) {
      // 提问计数和守卫流水提交后才允许并行推理。
      const reserved = await measurePhase("guard_reserve_ms", () => reserve(guardModel, "guard", signal));
      const context = normalizeContext({
        systemPrompt: guardPrompt(settings),
        messages: [{ role: "user", content: JSON.stringify({ previous, current: question }), timestamp: Date.now() }],
      });
      const decision = attempt(guardModel, context, "guard", () => {}, signal, {
        reserved, maxTokens: 64, historyMessages: previous?.reply ? 2 : previous ? 1 : 0,
      }).then(verdict => verdict === "ALLOW");
      approval = decision.catch(() => false);
      return { decision };
    },

    stream(context, options, stage) {
      const stream = createAssistantMessageEventStream();
      const callSignal = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
      const reasoning = stage === "reasoning";
      if (reasoning) requestFailure = undefined;
      let started = false;
      const maxTokens = reasoning ? undefined : options?.maxTokens ?? reasoningModel.maxTokens;
      const forward = event => {
        if (!started) {
          started = true;
          stream.push({ type: "start", partial: event.partial });
        }
        stream.push(event);
      };
      // Pi 取得完整消息就会执行工具，增量与最终消息都要等守卫放行。
      let pending = [];
      const ready = approval.then(allowed => {
        if (allowed && !callSignal.aborted) {
          for (const event of pending) forward(event);
          pending = null;
        }
        return allowed;
      });
      const response = attempt(reasoningModel, context, stage, event => {
        if (event.type !== "text_delta" || callSignal.aborted) return;
        if (pending) pending.push(event);
        else forward(event);
      }, callSignal, { maxTokens }).catch(error => {
        // Pi 可跳过失败的压缩。主模型截断时也要等守卫决定是否交付已生成的片段。
        const failure = error instanceof RequestError ? error : undefined;
        if (failure && (reasoning || !requestFailure)) requestFailure = failure;
        return failedMessage(reasoningModel, failure?.code, callSignal);
      });
      Promise.all([response, ready]).then(([message, allowed]) => {
        stream.end(allowed ? message : failedMessage(reasoningModel, "guard_denied", callSignal));
      });
      return stream;
    },
  };
}

export async function reconcileAttempts({ store, upstreams, router, reportError }) {
  for (const attempt of await store.pendingAttempts()) {
    await withTrace(null, async () => {
      try {
        if (attempt.amountUsd === null) {
          const receipt = await router.generation(attempt.generationId);
          await store.recordReceipt(attempt.id, receipt);
          Object.assign(attempt, receipt);
        }
        await settle(store, upstreams, [attempt]);
      } catch (error) {
        reportError(attempt.id, error);
      }
    }, { request_id: attempt.requestId, attempt_id: attempt.id });
  }
}
