import { RequestError } from "./errors.js";

const text = (value) => typeof value === "string";
const amount = (value) => text(value) && /^-?\d{1,20}(?:\.\d{1,18})?$/.test(value);
const modelId = (value) => text(value) && value.length <= 160 && /^[\w.-]+\/[\w.:-]+$/.test(value);
const toolNames = (value) => value === undefined || (Array.isArray(value) && value.every(text));
const policyText = (value) => text(value) && value.length <= 16000;
const limit = (value) => Number.isSafeInteger(value) && value > 0 && value <= 1000000;

export function createApi(baseUrl, token, errorCode, timeout = 4000) {
  const base = new URL(baseUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error("Invalid adapter URL");
  }
  return async (path, { method = "GET", subject, body, signal, idempotencyKey } = {}) => {
    const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
    if (subject) {
      headers["X-Tenant-Id"] = subject.tenantId;
      headers["X-Customer-Id"] = subject.customerId;
    }
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const deadline = AbortSignal.timeout(timeout);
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
  const crm = createApi(config.crmUrl, config.crmToken, "crm_unavailable");
  const saas = createApi(config.saasUrl, config.saasToken, "saas_unavailable");
  const tenant = (tenantId) => `/internal/xme/tenants/${encodeURIComponent(tenantId)}`;

  async function crmAccess(subject, signal) {
    const value = await crm("/internal/xme/access", { subject, signal });
    if (typeof value?.enabled !== "boolean") {
      throw new RequestError(503, "crm_unavailable");
    }
    return value;
  }

  return {
    async settings(subject, signal) {
      const [local, platform] = await Promise.all([
        crmAccess(subject, signal),
        saas(tenant(subject.tenantId) + "/runtime", { signal }),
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

    async credit(subject, signal) {
      const value = await saas(tenant(subject.tenantId) + "/credit", { signal });
      if (!value || !amount(value.available) || !text(value.periodId) || !value.periodId || value.periodId.length > 128) {
        throw new RequestError(503, "saas_unavailable");
      }
      if (value.available.startsWith("-") || !/[1-9]/.test(value.available)) {
        throw new RequestError(409, "credit_exhausted");
      }
      return value.periodId;
    },

    async charge(attempt) {
      await saas(tenant(attempt.tenantId) + "/credit/charges", {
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

    async balances(subject, kind, signal) {
      const result = await crm(`/internal/xme/balances?${new URLSearchParams({ kind })}`, { subject, signal });
      if (!Array.isArray(result) || !result.every((item) =>
        item && text(item.ref) && item.ref.length > 0 && item.ref.length <= 128
        && (kind === "wallet" || (text(item.suffix) && /^\d{1,4}$/.test(item.suffix)))
        && text(item.currency) && /^[A-Z0-9]{2,12}$/.test(item.currency)
        && amount(item.balance) && (item.dataTime == null || (text(item.dataTime) && Number.isFinite(Date.parse(item.dataTime))))
      )) {
        throw new RequestError(503, "crm_unavailable");
      }
      return result.map(({ ref, suffix, currency, balance, dataTime }) => ({
        ref, suffix: kind === "trading" ? suffix : null, currency, balance, dataTime: dataTime ?? null,
      }));
    },

    async authorizeDelivery(subject, references, signal) {
      if (references.length === 0) return;
      const kinds = [...new Set(references.map(({ kind }) => kind))];
      const [access, ...current] = await Promise.all([
        crmAccess(subject, signal), ...kinds.map((kind) => this.balances(subject, kind, signal)),
      ]);
      if (!access.enabled) throw new RequestError(403, "agent_disabled");
      const available = new Map(kinds.map((kind, index) => [kind, new Set(current[index].map(({ ref }) => ref))]));
      if (references.some(({ kind, ref }) => !available.get(kind).has(ref))) {
        throw new RequestError(403, "account_access_denied");
      }
    },
  };
}
