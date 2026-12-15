import { createHash } from "node:crypto";
import { RequestError } from "./errors.js";
import clientTools from "./mcp-tools.js";

const TRADING = "get_trading_accounts";
const WALLETS = "get_wallets";
const filters = new Map(clientTools.map(({ name, parameters }) => [name, parameters.properties]));

export function isClientTool(name) {
  return filters.has(name);
}

// Only catalog-defined filter names may appear in diagnostics.
export function toolQueryType(name, type) {
  return filters.get(name)?.type?.enum?.includes(type) ? type : undefined;
}

export function resultIds(data) {
  const rows = Array.isArray(data) ? data : data?.rows ?? [data];
  return rows.flatMap(({ id, accountRef, ticket, deal, positionId }) => {
    if (accountRef != null) return [String(accountRef)];
    if (id != null) return [String(id)];
    if (ticket != null || deal != null || positionId != null) return [JSON.stringify([ticket, deal, positionId])];
    return [];
  });
}

const accountFields = new Set(["account", "inAccount", "outAccount"]);

function isDateFilter(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return false;
  const iso = value.replace(" ", "T") + ".000Z";
  return Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString() === iso;
}

// 查询意图既要重新校验旧快照，也要限制新快照的内容。禁止收集问题、回答和任意工具参数。
function queryIntent(tool, parameters) {
  const intent = { tool };
  const fields = filters.get(tool);
  const type = toolQueryType(tool, parameters.type);
  if (type) intent.type = type;
  if (fields.isRead?.enum?.includes(parameters.isRead)) intent.isRead = parameters.isRead;
  if (fields.startTime && fields.endTime && isDateFilter(parameters.startTime) && isDateFilter(parameters.endTime)
    && parameters.startTime <= parameters.endTime) {
    intent.startTime = parameters.startTime;
    intent.endTime = parameters.endTime;
  }
  return intent;
}

function listTool({ tool, type }) {
  if (tool === TRADING || tool === "get_trading_details") return TRADING;
  if (tool === WALLETS) return WALLETS;
  if (tool === "get_fund_flows" && type === "trading") return TRADING;
  if (tool === "get_fund_flows" && type === "wallet") return WALLETS;
}

// 只有列表时，显式尾号或币种必须唯一匹配。undefined 表示未指定，null 表示无法确认。
function explicitRow(name, question, rows) {
  let labels;
  if (name === TRADING) {
    const suffix = /(?:尾号|末四位|\*{3}|ending in)\s*[为是:：]?\s*(\d{4})(?!\d)/gi;
    labels = Array.from(question.matchAll(suffix), (match) => match[1]);
  } else {
    const codes = question.toUpperCase().replaceAll("美元", " USD ").replaceAll("欧元", " EUR ")
      .replaceAll("港币", " HKD ").replaceAll("人民币", " CNY ").match(/[A-Z]{3,10}/g) ?? [];
    labels = codes.filter((code) => ["USD", "EUR", "HKD", "CNY"].includes(code) || rows.some((row) => row.currency === code));
  }
  if (!labels.length) return;
  const matches = rows.filter((row) => (name === TRADING ? row.account?.slice(-4) : row.currency) === labels[0]);
  return new Set(labels).size === 1 && matches.length === 1 ? matches[0] : null;
}

function createQueryContext({ previous, conversationId, question, enabled }) {
  // 指纹只在当前会话内比较。有效对象必须来自本轮授权的 CRM 列表，不能回放旧账号或拿尾号替代 ID。
  const key = (name, id) => id ? createHash("sha256").update(JSON.stringify([conversationId, name, id])).digest("base64url") : undefined;
  let prior = isClientTool(previous?.tool) && enabled(previous.tool) ? queryIntent(previous.tool, previous) : undefined;
  const lookup = prior && listTool(prior);
  if (lookup && !enabled(lookup)) prior = undefined;
  const priorKey = prior && lookup && typeof previous.selection === "string" && /^[\w-]{43}$/.test(previous.selection)
    ? previous.selection : undefined;
  const scopes = new Set();
  const selected = new Set();
  let candidate;
  let last;

  return {
    hint: prior && lookup ? { ...prior, listTool: lookup, selected: Boolean(priorKey) } : prior,
    record(tool, parameters, data) {
      last = queryIntent(tool, parameters);
      const name = listTool(last);
      if (!name) return;
      scopes.add(name);
      if (tool === name && Array.isArray(data)) {
        const rowKey = (row) => key(name, name === TRADING ? row.accountRef : row.id);
        const matches = lookup === name && priorKey ? data.filter((row) => rowKey(row) === priorKey) : [];
        const explicit = explicitRow(name, question, data);
        if (matches.length === 1 && (explicit === undefined || explicit === matches[0])) matches[0].previousSelection = true;
        // 撤权后即使只剩一个同尾号账户或同币种钱包，也不能自动切换。
        const fallback = lookup === name ? matches : data;
        const row = explicit === undefined ? (fallback.length === 1 ? fallback[0] : null) : explicit;
        candidate = row ? rowKey(row) : undefined;
      } else {
        const id = name === TRADING ? parameters.accountRef ?? parameters.accountId : parameters.walletId;
        // 不指定 walletId 表示全部钱包，不能退回列表中的旧选择。
        selected.add(key(name, id));
      }
    },
    get query() {
      if (!last) return prior && { ...prior, selection: priorKey };
      if (!listTool(last) || selected.size > 1 || scopes.size > 1) return last;
      const selection = selected.size ? [...selected][0] : candidate;
      return selection ? { ...last, selection } : last;
    },
  };
}

function modelData(name, parameters, data) {
  if (name === WALLETS) return data.map(({ id, currency, balance }) => ({ id, currency, balance }));
  if (name === TRADING) {
    const summary = ({ accountRef, account, serverId, serviceProperty, serviceType }) =>
      ({ accountRef, account, serverId, serviceProperty, serviceType });
    if (!parameters.accountRef) return data.map(summary);
    const { currency, balance, equity, credit } = data;
    return { ...summary(data), currency, balance, equity, credit };
  }
  if (name === "get_user_profile") {
    const { uid, displayName, role, email, mobile, loginTime, timeZone } = data;
    return parameters.type === "profile" ? { uid, displayName, role, email, mobile } : { loginTime, timeZone };
  }
  return data;
}

export function createTurnTools({ config, fetchTool, signal, previous, conversationId, question = "" }) {
  const enabled = (name) => [config.platform, config.tenant].every(({ toolNames }) => toolNames?.includes(name) ?? true);
  const context = createQueryContext({ previous, conversationId, question, enabled });
  const references = new Map();
  let failure;
  let usedPrivateData = false;
  const definitions = clientTools.filter(({ name }) => enabled(name)).map((tool) => ({
    ...tool,
    async execute(_callId, args, toolSignal) {
      usedPrivateData = true;
      const parameters = Object.fromEntries(Object.entries(args).filter(([, value]) => value != null));
      try {
        const scopedSignal = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
        const data = await fetchTool(tool.name, parameters, scopedSignal);
        if (tool.name === TRADING && parameters.accountRef && data?.accountRef !== parameters.accountRef) {
          throw new RequestError(403, "account_access_denied");
        }
        const key = JSON.stringify([tool.name, parameters]);
        const ids = [...new Set([...(references.get(key)?.ids ?? []), ...resultIds(data)])];
        references.set(key, { tool: tool.name, parameters, ids });
        const projection = modelData(tool.name, parameters, data);
        context.record(tool.name, parameters, projection);
        const content = JSON.stringify(projection, (key, value) =>
          accountFields.has(key) && value != null && !String(value).startsWith("***") ? "***" + String(value).slice(-4) : value);
        return { content: [{ type: "text", text: content }], details: {} };
      } catch (error) {
        failure ??= error instanceof RequestError ? error : new RequestError(503, "crm_unavailable");
        throw failure;
      }
    },
  }));

  return {
    definitions,
    previousQuery: context.hint,
    get query() { return context.query; },
    get usesPrivateData() { return usedPrivateData; },
    get failure() { return failure; },
    get references() { return [...references.values()]; },
  };
}
