import { RequestError } from "./errors.js";
import { isClientTool, resultIds } from "./tools.js";

const text = (value) => typeof value === "string";
const amount = (value) => text(value) && /^-?\d{1,20}(?:\.\d{1,18})?$/.test(value);
const modelId = (value) => text(value) && value.length <= 160 && /^[\w.-]+\/[\w.:-]+$/.test(value);
const toolNames = (value) => value === undefined || (Array.isArray(value) && value.every(text));
const policyText = (value) => text(value) && value.length <= 16000;
const limit = (value) => Number.isSafeInteger(value) && value > 0 && value <= 1000000;

function createApi(baseUrl, token, errorCode, saasTenantId) {
  const base = new URL(baseUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error("Invalid adapter URL");
  }
  return async (path, { method = "GET", subject, body, signal, idempotencyKey } = {}) => {
    const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
    if (subject) {
      headers["X-Tenant-Id"] = saasTenantId;
      headers["X-Customer-Id"] = subject.customerId;
    }
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const deadline = AbortSignal.timeout(4000);
    try {
      const response = await fetch(new URL(path, base), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      if (response.status === 403 && subject) throw new RequestError(403, "crm_access_denied");
      if (!response.ok) throw new RequestError(503, errorCode);
      return response.status === 204 ? undefined : await response.json();
    } catch (error) {
      if (error instanceof RequestError) throw error;
      if (signal?.aborted) throw signal.reason;
      throw new RequestError(503, errorCode);
    }
  };
}

export function createUpstreams(config) {
  const crm = createApi(config.crmUrl, config.crmToken, "crm_unavailable", config.saasTenantId);
  const saas = createApi(config.saasUrl, config.saasToken, "saas_unavailable");
  const tenantPath = `/internal/xme/tenants/${encodeURIComponent(config.saasTenantId)}`;

  async function crmAccess(subject, signal) {
    const value = await crm("/internal/xme/access", { subject, signal });
    if (typeof value?.enabled !== "boolean") {
      throw new RequestError(503, "crm_unavailable");
    }
    return value;
  }

  function clientTool(subject, tool, parameters, signal) {
    if (!isClientTool(tool)) throw new RequestError(403, "crm_access_denied");
    return crm(`/internal/mcp/tools/${tool}?${new URLSearchParams(parameters)}`, { subject, signal });
  }

  return {
    clientTool,

    async settings(subject, signal) {
      const [local, platform] = await Promise.all([
        crmAccess(subject, signal),
        saas(tenantPath + "/runtime", { signal }),
      ]);
      if (local.enabled === false || platform?.enabled === false) throw new RequestError(403, "agent_disabled");
      if (!policyText(local.systemPrompt) || !policyText(local.guardRules) || !text(local.version) || !toolNames(local.toolNames)
          || (local.knowledgeEnabled !== undefined && typeof local.knowledgeEnabled !== "boolean")) {
        throw new RequestError(503, "crm_unavailable");
      }
      if (platform?.enabled !== true || !modelId(platform.guardModel) || !Array.isArray(platform.reasoningModels)
          || platform.reasoningModels.length === 0 || platform.reasoningModels.length > 3
          || !platform.reasoningModels.every(modelId) || !policyText(platform.systemPrompt)
          || !policyText(platform.guardRules) || !text(platform.version) || !toolNames(platform.toolNames)
          || !limit(platform.limits?.perMinute) || !limit(platform.limits?.perDay)) {
        throw new RequestError(503, "saas_unavailable");
      }
      return {
        guardModel: platform.guardModel,
        reasoningModels: [...new Set(platform.reasoningModels)],
        platform: {
          version: platform.version, systemPrompt: platform.systemPrompt, guardRules: platform.guardRules,
          toolNames: platform.toolNames,
        },
        tenant: {
          version: local.version, systemPrompt: local.systemPrompt, guardRules: local.guardRules,
          toolNames: local.toolNames, knowledgeEnabled: local.knowledgeEnabled === true,
        },
        limits: platform.limits,
      };
    },

    async searchKnowledge(subject, question, signal) {
      const maxPassages = 5;
      const result = await crm("/internal/xme/knowledge/search", {
        method: "POST", subject, body: { query: question, limit: maxPassages }, signal,
      }).catch((error) => {
        if (error.code === "crm_unavailable") throw new RequestError(503, "knowledge_unavailable");
        throw error;
      });
      if (!Array.isArray(result)) throw new RequestError(503, "knowledge_unavailable");
      const passages = result.slice(0, maxPassages);
      if (!passages.every((item) => item && text(item.ref) && item.ref.length > 0 && item.ref.length <= 128
          && text(item.title) && text(item.excerpt) && item.excerpt.trim())) {
        throw new RequestError(503, "knowledge_unavailable");
      }
      return passages.map(({ ref, title, excerpt }) => ({
        ref, title: title.slice(0, 200), excerpt: excerpt.slice(0, 1200),
      }));
    },

    async credit(signal) {
      const value = await saas(tenantPath + "/credit", { signal });
      if (!value || !amount(value.available) || !text(value.periodId) || !value.periodId || value.periodId.length > 128) {
        throw new RequestError(503, "saas_unavailable");
      }
      if (value.available.startsWith("-") || !/[1-9]/.test(value.available)) {
        throw new RequestError(409, "credit_exhausted");
      }
      return value.periodId;
    },

    async charge(attempt) {
      await saas(tenantPath + "/credit/charges", {
        method: "POST",
        idempotencyKey: attempt.id,
        body: {
          attemptId: attempt.id,
          requestId: attempt.requestId,
          periodId: attempt.periodId,
          stage: attempt.stage,
          modelId: attempt.modelId,
          generationId: attempt.generationId,
          inputTokens: attempt.inputTokens,
          outputTokens: attempt.outputTokens,
          amountUsd: attempt.amountUsd,
        },
      });
    },

    async authorizeDelivery(subject, references, signal) {
      if (references.length === 0) return;
      const current = new Map();
      const access = await crmAccess(subject, signal);
      if (!access.enabled) throw new RequestError(403, "agent_disabled");
      for (const reference of references) {
        // Balance cards use the account ID and older snapshots still store the same kind/ref shape.
        const tool = reference.tool ?? (reference.kind === "wallet" ? "get_wallets" : "get_trading_accounts");
        const parameters = reference.parameters ?? {};
        const key = JSON.stringify([tool, parameters]);
        if (!current.has(key)) {
          const result = await clientTool(subject, tool, parameters, signal);
          current.set(key, new Set(resultIds(result)));
        }
        const ids = reference.ids ?? [reference.ref];
        if (ids.some((id) => !current.get(key).has(id))) {
          throw new RequestError(403, "account_access_denied");
        }
      }
    },
  };
}
