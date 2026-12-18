import { createHash } from "node:crypto";
import { RequestError } from "./errors.js";
import { isClientTool, qaTitleHash, resultIds, toolQueryType } from "./tools.js";
import { beginKnowledge, beginTool, failureFields, log, measurePhase, traceId } from "./logging.js";

const text = (value) => typeof value === "string";
const amount = (value) => text(value) && /^-?\d{1,20}(?:\.\d{1,18})?$/.test(value);
const modelId = (value) => text(value) && value.length <= 160 && /^[\w.-]+\/[\w.:-]+$/.test(value);
const toolNames = (value) => value === undefined || (Array.isArray(value) && value.every(text));
const policyText = (value) => text(value) && value.length <= 16000;
const limit = (value, max) => Number.isSafeInteger(value) && value > 0 && value <= max;
const verificationConcurrency = 4;

function createApi(baseUrl, token, errorCode, saasTenantCode, tenantProof) {
  const base = new URL(baseUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
    throw new Error("Invalid adapter URL");
  }
  return async (path, { method = "GET", subject, body, signal, expectedStatus, recoverable, qaHash, timeoutMs = 4000 } = {}) => {
    const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
    if (tenantProof) headers["X-XME-Tenant-Proof"] = tenantProof;
    const trace = traceId();
    if (trace) headers["X-Trace-Id"] = trace;
    if (subject) {
      headers["X-Tenant-Code"] = saasTenantCode;
      headers["X-Customer-Id"] = subject.customerId;
    }
    if (qaHash) headers["X-XME-QA-SHA256"] = qaHash;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const deadline = AbortSignal.timeout(timeoutMs);
    const start = performance.now();
    let status;
    try {
      const response = await fetch(new URL(path, base), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      });
      status = response.status;
      if (response.status === 403 && subject) throw new RequestError(403, "crm_access_denied");
      // 只有约定的业务错误码允许模型重试。
      const code = recoverable?.[status];
      if (code && (await response.json()).error === code) throw new RequestError(status, code);
      if (!response.ok || (expectedStatus && response.status !== expectedStatus)) throw new RequestError(503, errorCode);
      return response.status === 204 ? undefined : await response.json();
    } catch (error) {
      const fields = { event: "upstream.failed", upstream: subject ? "crm-client" : "rrh-saas-admin",
        operation: path.split("?")[0].split("/").at(-1), http_status: status,
        error_code: error instanceof RequestError ? error.code : errorCode,
        duration_ms: Math.round(performance.now() - start), timeout: deadline.aborted };
      if (signal?.aborted || status === 403 || fields.error_code === recoverable?.[status]) log.warn(fields, "Upstream request stopped");
      else log.error(fields, "Upstream request failed");
      if (error instanceof RequestError) throw error;
      if (signal?.aborted) throw signal.reason;
      throw new RequestError(503, errorCode);
    }
  };
}

export function createUpstreams(config) {
  const crmClient = createApi(config.crmClientUrl, config.crmToken, "crm_unavailable", config.saasTenantCode);
  const proof = createHash("sha256").update("xme-saas-v1:" + config.crmToken).digest("hex");
  const saas = createApi(config.saasUrl, config.saasToken, "saas_unavailable", undefined, proof);
  const tenantPath = `/internal/xme/tenants/${encodeURIComponent(config.saasTenantCode)}`;

  async function crmAccess(subject, signal, question) {
    const value = await crmClient("/internal/xme/access", { subject, signal, qaHash: question && qaTitleHash(question) });
    if (typeof value?.enabled !== "boolean") {
      throw new RequestError(503, "crm_unavailable");
    }
    return value;
  }

  async function clientTool(subject, tool, parameters, signal, verification = false) {
    if (!isClientTool(tool)) throw new RequestError(403, "crm_access_denied");
    const start = performance.now();
    const fields = { tool, verification, ...beginTool(verification) };
    log.info({ ...fields, event: "tool.started" }, "CRM tool started");
    if (log.isLevelEnabled("debug")) {
      log.debug({ ...fields, event: "tool.filters",
        has_account: parameters.accountRef != null || parameters.accountId != null,
        has_wallet: parameters.walletId != null, has_order: parameters.orderId != null,
        has_time_range: parameters.startTime != null && parameters.endTime != null,
        query_type: toolQueryType(tool, parameters.type),
      }, "Tool filter summary");
    }
    try {
      const data = await crmClient(`/internal/mcp/tools/${tool}?${new URLSearchParams(parameters)}`, { subject, signal });
      const rows = Array.isArray(data) ? data : data?.rows;
      log.info({ ...fields, event: "tool.completed", result_count: Array.isArray(rows) ? rows.length : Number(data != null),
        duration_ms: Math.round(performance.now() - start) }, "CRM tool completed");
      return data;
    } catch (error) {
      log.warn({ ...fields, event: "tool.failed", ...failureFields(error),
        duration_ms: Math.round(performance.now() - start) }, "CRM tool failed");
      throw error;
    }
  }

  async function knowledge(subject, operation, body, signal) {
    const start = performance.now();
    const preflight = operation === "preflight";
    const search = operation !== "read";
    const recoverable = { 400: "invalid_request", 404: search ? undefined : "knowledge_not_found" };
    beginKnowledge(operation);
    log.info({ event: "knowledge.started", operation }, "Knowledge request started");
    try {
      const result = await crmClient("/internal/xme/knowledge/" + operation, {
        method: "POST", subject, body, signal, recoverable,
        timeoutMs: preflight ? 450 : search ? 6000 : 4000,
      });
      const rows = search ? result : [result];
      if (!Array.isArray(rows) || rows.length > (preflight ? 1 : 5)) throw new RequestError(503, "knowledge_unavailable");
      const passages = rows.map(({ ref, title, excerpt, offset, nextOffset, source }, index) => {
        if (!/^knowledge:[1-9]\d*$/.test(ref) || !text(title) || !text(excerpt) || !Number.isInteger(offset)
            || (nextOffset != null && !(Number.isInteger(nextOffset) && nextOffset > offset))
            || (!search && (ref !== body.ref || offset !== body.offset))) {
          throw new RequestError(503, "knowledge_unavailable");
        }
        const page = { ref, title: title.slice(0, 200), excerpt: excerpt.slice(0, 1200), offset, nextOffset: nextOffset ?? null };
        if (search && index === 0 && source === "semantic_qa" && nextOffset == null) page.source = source;
        return page;
      });
      log.info({ event: preflight ? "knowledge.preflight" : search ? "knowledge.searched" : "knowledge.read", hits: passages.length,
        keyword_count: search ? 1 + (body.keywords?.length ?? 0) : undefined, semantic_qa: !!passages[0]?.source,
        duration_ms: Math.round(performance.now() - start) }, "Knowledge request completed");
      if (passages.length && log.isLevelEnabled("debug")) {
        log.debug({ event: "knowledge.references", ref_hashes: passages.map(({ ref }) =>
          createHash("sha256").update(config.saasTenantCode + ":" + ref).digest("hex").slice(0, 16)) },
        "Knowledge reference fingerprints");
      }
      return search ? passages : passages[0];
    } catch (error) {
      if (error instanceof RequestError && recoverable[error.status] === error.code) return { error: error.code };
      const failure = error instanceof RequestError && error.status === 403 ? error : new RequestError(503, "knowledge_unavailable");
      log.warn({ event: preflight ? "knowledge.preflight_failed" : "knowledge.failed", operation, duration_ms: Math.round(performance.now() - start),
        ...failureFields(failure) }, "Knowledge request failed");
      throw failure;
    }
  }

  return {
    clientTool,

    async settings(subject, signal, question, { needsRuntime = true, checks } = {}) {
      const access = measurePhase("crm_access_ms", () => crmAccess(subject, signal, question));
      checks?.set("access", access);
      const [local, platform] = await Promise.all([
        access,
        Promise.resolve(needsRuntime).then(needed => needed &&
          measurePhase("saas_runtime_ms", () => saas(tenantPath + "/runtime", { signal }))),
      ]);
      if (!(await needsRuntime)) return;
      if (local.enabled === false || platform?.enabled === false) throw new RequestError(403, "agent_disabled");
      if (!policyText(local.systemPrompt) || !text(local.version) || !toolNames(local.toolNames)
          || (local.knowledgeEnabled !== undefined && typeof local.knowledgeEnabled !== "boolean")) {
        throw new RequestError(503, "crm_unavailable");
      }
      if (platform?.enabled !== true || !modelId(platform.guardModel) || !modelId(platform.reasoningModel)
          || !policyText(platform.systemPrompt)
          || (platform.tenantPrompt !== undefined && (!text(platform.tenantPrompt) || platform.tenantPrompt.length > 2000))
          || !policyText(platform.guardRules) || !platform.guardRules.trim() || !text(platform.version) || !toolNames(platform.toolNames)
          || !limit(platform.limits?.perMinute, 100_000) || !limit(platform.limits?.perDay, 1_000_000)) {
        throw new RequestError(503, "saas_unavailable");
      }
      const credit = platform.credit;
      if (!amount(credit?.available) || !text(credit.periodId) || !credit.periodId || credit.periodId.length > 128) {
        throw new RequestError(503, "saas_unavailable");
      }
      if (credit.available.startsWith("-") || !/[1-9]/.test(credit.available)) {
        log.warn({ event: "credit.checked", available: false }, "Credit exhausted");
        throw new RequestError(409, "credit_exhausted");
      }
      return {
        periodId: credit.periodId,
        crmTime: local.crmTime,
        availableCredit: credit.available,
        guardModel: platform.guardModel,
        reasoningModel: platform.reasoningModel,
        platform: {
          version: platform.version, systemPrompt: platform.systemPrompt, guardRules: platform.guardRules,
          toolNames: platform.toolNames,
        },
        tenant: {
          version: local.version, systemPrompt: local.systemPrompt.trim() ? local.systemPrompt : (platform.tenantPrompt ?? ""),
          tone: local.tone,
          toolNames: local.toolNames, knowledgeEnabled: local.knowledgeEnabled === true,
          matchedQaRef: local.matchedQaRef,
        },
        limits: platform.limits,
      };
    },

    async preflightKnowledge(subject, query, signal) {
      try {
        const rows = await measurePhase("preflight_ms", () => knowledge(subject, "preflight", { query }, signal));
        return rows[0];
      } catch (error) {
        if (signal.aborted || error.status === 403) throw error;
        // 预取超时或未命中时，保留模型的常规检索路径。
      }
    },

    searchKnowledge(subject, { query, keywords }, signal) {
      return knowledge(subject, "search", { query, keywords, limit: 5 }, signal);
    },

    readKnowledge(subject, parameters, signal) {
      return knowledge(subject, "read", parameters, signal);
    },

    usage(event) {
      return saas(tenantPath + "/usage/agent", { method: "POST", body: event, expectedStatus: 204 });
    },

    async chargeBatch(attempts) {
      await saas(tenantPath + "/credit/charges/batch", {
        method: "POST",
        expectedStatus: 204,
        body: attempts.map(attempt => ({
          attemptId: attempt.id,
          requestId: attempt.requestId,
          periodId: attempt.periodId,
          stage: attempt.stage,
          modelId: attempt.modelId,
          generationId: attempt.generationId,
          inputTokens: attempt.inputTokens,
          outputTokens: attempt.outputTokens,
          amountUsd: attempt.amountUsd,
        })),
      });
    },

    async authorizeDelivery(subject, references, signal, checks = new Map()) {
      if (references.length === 0) return;
      if (!checks.has("access")) checks.set("access", crmAccess(subject, signal));
      const access = await checks.get("access");
      if (!access.enabled) throw new RequestError(403, "agent_disabled");
      const verify = async ({ tool, parameters, ids }) => {
        const query = new URLSearchParams(parameters);
        query.sort();
        const key = `${tool}?${query}`;
        if (!checks.has(key)) {
          checks.set(key, clientTool(subject, tool, parameters, signal, true).then((data) => new Set(resultIds(data))));
        }
        const visible = await checks.get(key);
        if (ids.some((id) => !visible.has(id))) {
          throw new RequestError(403, "account_access_denied");
        }
      };
      // 同批请求全部结束后按原顺序处理失败，避免历史翻页时前一批仍在占用连接。
      for (let i = 0; i < references.length; i += verificationConcurrency) {
        const batch = references.slice(i, i + verificationConcurrency);
        const results = await Promise.allSettled(batch.map(verify));
        const failure = results.find(result => result.status === "rejected");
        if (failure) throw failure.reason;
      }
    },
  };
}
