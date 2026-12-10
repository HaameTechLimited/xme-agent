import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, InMemoryCredentialStore, normalizeContext } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { RequestError } from "./errors.js";

const noCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const textOf = (message) => message?.content.filter(({ type }) => type === "text").map(({ text }) => text).join("") ?? "";
const validCost = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const decimalCost = (value) => value.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 18 });
const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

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
        compat: { openRouterRouting: { allow_fallbacks: false }, supportsUsageInStreaming: true },
      };
    },

    send(model, context, { stage, signal, maxTokens, captureGeneration, captureUsage }) {
      return streamSimple(model, context, {
        apiKey, signal, maxTokens, maxRetries: 0, cacheRetention: "none",
        onPayload: (payload) => ({
          ...payload,
          reasoning: stage === "guard" ? { enabled: false } : { effort: "low" },
          provider: { ...payload.provider, allow_fallbacks: false },
        }),
        onProviderStreamEvent: (chunk) => {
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

async function settle(store, upstreams, charge) {
  await upstreams.charge(charge);
  await store.charged(charge.id);
}

export function createModelRun({ turn, subject, periodId, settings, signal, store, upstreams, router }) {
  let remaining = 7;
  let accountingFailure;
  let requestFailure;
  const guardModel = router.model(settings.guardModel);
  const reasoningModel = router.model(settings.reasoningModel);

  async function attempt(model, context, stage, onEvent, callSignal = signal, maxTokens) {
    callSignal.throwIfAborted();
    if (accountingFailure) throw accountingFailure;
    const countsTowardLimit = stage !== "guard";
    if (countsTowardLimit && remaining <= 0) throw new RequestError(422, "model_call_limit");
    if (countsTowardLimit) remaining--;
    const info = { id: randomUUID(), requestId: turn.id, periodId, stage, modelId: model.id };
    try {
      await store.newAttempt(info, subject, settings.limits);
    } catch (error) {
      if (countsTowardLimit) remaining++;
      throw error;
    }
    let generationId = null;
    let counts = { inputTokens: null, outputTokens: null };
    function captureGeneration(id) {
      if (generationId || typeof id !== "string" || !id || id.length > 200) return;
      generationId = id;
      // Save early for recovery. The final receipt also carries the ID if this write fails.
      void store.recordGeneration(info.id, id).catch(() => console.warn("xme_agent_generation_write_delayed", info.id));
    }
    const timeout = AbortSignal.timeout(stage === "guard" ? 12_000 : 20_000);
    const providerSignal = AbortSignal.any([callSignal, timeout]);
    let message;
    let requestError;
    const startedAt = performance.now();
    try {
      const upstream = router.send(model, context, {
        stage,
        signal: providerSignal,
        maxTokens,
        captureGeneration,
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
    }
    const latencyMs = Math.round(performance.now() - startedAt);
    captureGeneration(message.responseId);
    const { usage } = message;
    const usable = stage === "guard" ? ["ALLOW", "BLOCK"].includes(textOf(message).trim())
      : Boolean(textOf(message).trim() || message.content.some(({ type }) => type === "toolCall"));
    const receipt = {
      latencyMs,
      outcome: message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" || !usable ? "failed" : "completed",
      generationId, ...counts,
      amountUsd: usage?.cost.totalFromProvider === true && validCost(usage.cost.total) ? decimalCost(usage.cost.total) : null,
    };
    try {
      await store.recordReceipt(info.id, receipt);
      if (receipt.amountUsd !== null) await settle(store, upstreams, { ...info, ...receipt, generationId });
    } catch (error) {
      accountingFailure = error;
      throw error;
    }
    if (requestError) throw requestError;
    return message;
  }

  return {
    reasoningModel,
    get requestFailure() { return requestFailure; },

    async guard(question, reference, systemPrompt) {
      const context = normalizeContext({
        systemPrompt,
        messages: [{ role: "user", content: JSON.stringify({ question, reference }), timestamp: Date.now() }],
      });
      const message = await attempt(guardModel, context, "guard", () => {}, signal, 16);
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new RequestError(503, "guard_unavailable");
      }
      const verdict = textOf(message).trim();
      if (verdict === "ALLOW") return true;
      if (verdict === "BLOCK") return false;
      throw new RequestError(503, "guard_unavailable");
    },

    stream(context, options, stage) {
      const stream = createAssistantMessageEventStream();
      const callSignal = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
      const reasoning = stage === "reasoning";
      if (reasoning) requestFailure = undefined;
      let started = false;
      const maxTokens = reasoning ? 800 : options?.maxTokens ?? reasoningModel.maxTokens;
      void attempt(reasoningModel, context, stage, (event) => {
        if (event.type !== "text_delta") return;
        if (!started) {
          started = true;
          stream.push({ type: "start", partial: event.partial });
        }
        stream.push(event);
      }, callSignal, maxTokens).then(
        (message) => stream.end(message),
        (error) => {
          // Pi can skip failed compaction and continue the answer.
          const failure = error instanceof RequestError ? error : undefined;
          if (failure && (reasoning || !requestFailure)) requestFailure = failure;
          stream.end(failedMessage(reasoningModel, failure?.code, callSignal));
        },
      );
      return stream;
    },
  };
}

export async function reconcileAttempts({ store, upstreams, router, reportError }) {
  for (const attempt of await store.pendingAttempts()) {
    try {
      if (attempt.amountUsd === null) {
        const receipt = await router.generation(attempt.generationId);
        await store.recordReceipt(attempt.id, receipt);
        Object.assign(attempt, receipt);
      }
      await settle(store, upstreams, attempt);
    } catch {
      reportError(attempt.id);
    }
  }
}

export { textOf };
