import { randomUUID } from "node:crypto";
import { createAssistantMessageEventStream, InMemoryCredentialStore, normalizeContext } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { RequestError } from "./errors.js";

const noCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const textOf = (message) => message?.content.filter(({ type }) => type === "text").map(({ text }) => text).join("") ?? "";
const validCost = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const decimalCost = (value) => value.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 18 });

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

    send(model, context, { signal, maxTokens, temperature, captureGeneration, captureUsage }) {
      return streamSimple(model, context, {
        apiKey, signal, maxTokens, temperature, maxRetries: 0, cacheRetention: "none",
        onPayload: (payload) => ({ ...payload, provider: { ...payload.provider, allow_fallbacks: false } }),
        onProviderStreamEvent: async (chunk) => {
          if (chunk?.usage) captureUsage(chunk.usage);
          if (typeof chunk?.id === "string") await captureGeneration(chunk.id);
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
        inputTokens: data.tokens_prompt ?? null, outputTokens: data.tokens_completion ?? null,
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

export function createModelRun({ turn, settings, signal, store, upstreams, router }) {
  let remaining = 7;
  let accountingFailure;
  let requestFailure;
  let reasoningIndex = 0;
  const models = settings.reasoningModels.map((id) => router.model(id));

  async function attempt(model, context, stage, onEvent, callSignal = signal, maxTokens) {
    callSignal.throwIfAborted();
    if (accountingFailure) throw accountingFailure;
    if (remaining-- <= 0) throw new RequestError(422, "model_call_limit");
    const periodId = await upstreams.credit(callSignal);
    callSignal.throwIfAborted();
    const info = { id: randomUUID(), requestId: turn.id, periodId, stage, modelId: model.id };
    await store.newAttempt(info);
    let generationId = null;
    let inputTokens = null;
    let outputTokens = null;
    async function captureGeneration(id) {
      if (generationId || !id || id.length > 200) return;
      await store.recordGeneration(info.id, id);
      generationId = id;
    }
    const timeout = AbortSignal.timeout(stage === "guard" ? 5000 : 20000);
    const providerSignal = AbortSignal.any([callSignal, timeout]);
    let message;
    let requestError;
    const startedAt = performance.now();
    try {
      const upstream = router.send(model, context, {
        signal: providerSignal,
        maxTokens: stage === "compaction" ? maxTokens ?? model.maxTokens : stage === "guard" ? 16 : settings.reasoningMaxTokens,
        temperature: stage === "reasoning" ? settings.reasoningTemperature : stage === "guard" ? 0 : 0.2,
        captureGeneration,
        captureUsage(usage) {
          if (Number.isSafeInteger(usage.prompt_tokens) && usage.prompt_tokens >= 0) inputTokens = usage.prompt_tokens;
          if (Number.isSafeInteger(usage.completion_tokens) && usage.completion_tokens >= 0) outputTokens = usage.completion_tokens;
        },
      });
      for await (const event of upstream) {
        await captureGeneration(event.partial?.responseId ?? event.message?.responseId ?? event.error?.responseId);
        onEvent(event);
      }
      message = await upstream.result();
    } catch (error) {
      if (error instanceof RequestError) requestError = error;
      message = failedMessage(model, error?.code, providerSignal);
    }
    const latencyMs = Math.round(performance.now() - startedAt);
    await captureGeneration(message.responseId);
    const { usage } = message;
    const usable = stage === "guard" ? ["ALLOW", "BLOCK"].includes(textOf(message).trim())
      : Boolean(textOf(message).trim() || message.content.some(({ type }) => type === "toolCall"));
    const receipt = {
      latencyMs,
      outcome: message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" || !usable ? "failed" : "completed",
      inputTokens, outputTokens,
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
    const retryable = !callSignal.aborted && (timeout.aborted
      || (message.stopReason === "error" && /^5\d\d(?:\D|$)/.test(message.errorMessage ?? "")));
    return { message, retryable };
  }

  return {
    firstModel: models[0],
    get requestFailure() { return requestFailure; },

    async guard(question, reference, systemPrompt) {
      const context = normalizeContext({
        systemPrompt,
        messages: [{ role: "user", content: JSON.stringify({ question, reference }), timestamp: Date.now() }],
      });
      const { message } = await attempt(router.model(settings.guardModel), context, "guard", () => {});
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        throw new RequestError(503, "guard_unavailable");
      }
      const verdict = textOf(message).trim();
      if (verdict === "ALLOW") return true;
      if (verdict === "BLOCK") return false;
      throw new RequestError(503, "guard_unavailable");
    },

    stream(model, context, options, stage) {
      const stream = createAssistantMessageEventStream();
      const callSignal = options?.signal ? AbortSignal.any([signal, options.signal]) : signal;
      const reasoning = stage === "reasoning";
      if (reasoning) requestFailure = undefined;
      async function run() {
        let final;
        let started = false;
        const candidates = models.slice(reasoningIndex);
        if (!reasoning) candidates.push(...models.slice(0, reasoningIndex));
        for (const candidate of candidates) {
          let producedText = false;
          const result = await attempt(candidate, context, stage, (event) => {
            if (event.type !== "text_delta") return;
            producedText = true;
            if (!started) {
              started = true;
              stream.push({ type: "start", partial: event.partial });
            }
            stream.push(event);
          }, callSignal, options?.maxTokens);
          final = result.message;
          if (!producedText && result.retryable) continue;
          if (reasoning && final.stopReason !== "error" && final.stopReason !== "aborted"
              && (textOf(final) || final.content.some(({ type }) => type === "toolCall"))) {
            reasoningIndex = models.indexOf(candidate);
          }
          break;
        }
        return final;
      }
      void run().then(
        (message) => stream.end(message),
        (error) => {
          // Pi can skip failed compaction and continue the answer.
          const failure = error instanceof RequestError ? error : undefined;
          if (failure && (reasoning || !requestFailure)) requestFailure = failure;
          stream.end(failedMessage(model, failure?.code, callSignal));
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
