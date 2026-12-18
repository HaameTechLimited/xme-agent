import { createHash } from "node:crypto";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { RequestError } from "./errors.js";
import clientTools from "./mcp-tools.js";

const TRADING = "get_trading_accounts";
const WALLETS = "get_wallets";

export function isInbox(name, parameters) {
  return name === "get_messages_and_announcements" && parameters?.type !== "announcements";
}
const filters = new Map(clientTools.map(({ name, parameters }) => [name, parameters.properties]));

// 仅供 Agent 使用，独立于对外 MCP 工具清单和客户账户授权。
const keyword = { type: "string", minLength: 1, maxLength: 120, pattern: "\\S" };
const maxSearchTerms = 5;
const searchTool = {
  name: "search_knowledge", label: "搜索知识库",
  description: "一次搜索一个核心业务词 query 和最多 4 个相关词 keywords，例如出金审核、审核记录、资金流水、未到账。一次返回最多 5 段正文，每段最多 1200 字，内容足够就直接回答。",
  parameters: {
    type: "object", properties: { query: keyword, keywords: { type: "array", items: keyword, maxItems: maxSearchTerms - 1 } },
    required: ["query"], additionalProperties: false,
  },
};
const knowledgeTools = [
  searchTool,
  {
    name: "read_knowledge", label: "读取知识库", executionMode: "sequential",
    description: "仅在搜索返回的正文不足时用本轮命中的 ref 补读。字符偏移 offset 从 0 开始，可减小 offset 回读前文，向后续读用 nextOffset，null 表示已到末尾。每次最多 1200 字符。",
    parameters: {
      type: "object", properties: {
        ref: { type: "string" },
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 1, maximum: 1200 },
      },
      required: ["ref"], additionalProperties: false,
    },
  },
];

export function isClientTool(name) {
  return filters.has(name);
}

export function isKnownTool(name) {
  return isClientTool(name) || knowledgeTools.some((tool) => tool.name === name);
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

function maskFundAccount(key, value) {
  if (!accountFields.has(key) || value == null || String(value).startsWith("***")) return value;
  const number = String(value);
  return "***" + (number.length > 4 ? number.slice(-4) : "");
}

function isDateFilter(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)) return false;
  const iso = value.replace(" ", "T") + ".000Z";
  return Number.isFinite(Date.parse(iso)) && new Date(iso).toISOString() === iso;
}

// 查询线索只保留工具允许的筛选条件。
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

// 只预取明确沿用对象的私有追问。钱包余额一次列表查询即可，无需提前读取。
function followsSelection(hint, question) {
  if (!hint?.selected || /\d{4}|另一个|换成|改查|全部|所有|\b(?:another|other|all)\b/i.test(question)) return false;
  if (!/它|(?:这|那|该|刚才|上一个)(?:个|的)?(?:交易)?(?:账户|账号|钱包)|\b(?:it|its|(?:this|that|same) (?:account|wallet))\b/i.test(question)) return false;
  if (hint.listTool === WALLETS && /账户|账号|\baccount\b/i.test(question)) return false;
  if (hint.listTool === TRADING && /钱包|\bwallet\b/i.test(question)) return false;
  return /流水|明细|入金|出金|转账|\b(?:flows?|transactions?|deposits?|withdrawals?)\b/i.test(question)
    || (hint.listTool === TRADING && /余额|净值|持仓|挂单|成交|\b(?:balance|equity|positions?|orders?)\b/i.test(question));
}

function createQueryContext({ previous, conversationId, question, enabled }) {
  // 只在当前会话内用指纹匹配本轮授权列表。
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

  function listSelection(name, data) {
    const rowKey = (row) => key(name, name === TRADING ? row.accountRef : row.id);
    const matches = lookup === name && priorKey ? data.filter((row) => rowKey(row) === priorKey) : [];
    const explicit = explicitRow(name, question, data);
    const match = matches.length === 1 && (explicit === undefined || explicit === matches[0]) ? matches[0] : undefined;
    // 撤权后即使只剩一个同尾号账户或同币种钱包，也不能自动切换。
    const fallback = lookup === name ? match : data.length === 1 && data[0];
    const row = explicit === undefined ? fallback : explicit;
    return { match, selection: row ? rowKey(row) : undefined };
  }

  return {
    hint: prior && lookup ? { ...prior, listTool: lookup, selected: Boolean(priorKey) } : prior,
    listSelection,
    record(tool, parameters, data) {
      last = queryIntent(tool, parameters);
      const name = listTool(last);
      if (!name) return;
      scopes.add(name);
      if (tool === name && Array.isArray(data)) {
        const { match, selection } = listSelection(name, data);
        if (match) match.previousSelection = true;
        candidate = selection;
      } else {
        const id = name === TRADING ? parameters.accountRef ?? parameters.accountId : parameters.walletId;
        // 省略 walletId 表示全部钱包。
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
  if (isInbox(name, parameters)) {
    // CRM 按收件记录的模板编号处理正文。
    const { rows, total, pageNum, pageSize, hasMore } = data;
    return { total, pageNum, pageSize, hasMore, rows: rows.map(({ title, content, isRead, sendTime, expireTime }) =>
      ({ title, content, isRead, sendTime, expireTime })) };
  }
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

// 与 CRM 按标题匹配的规则一致，QA 匹配只发送摘要。
export function qaTitleHash(text) {
  const title = text.trim().replaceAll("？", "?").replace(/\?+$/, "").toLowerCase();
  if (title && title.length <= 200) return createHash("sha256").update(title).digest("hex");
}

function searchTerms({ query, keywords = [] }) {
  return [...new Set([query, ...keywords].map(word => word.trim()))];
}

// 仅供 CRM 本地预检索。跳过预取不影响模型按需调用工具。
export function preflightQuery(question) {
  const text = question.trim();
  if (text.length < 4 || text.length > 120) return;
  if (/@|https?:\/\/|\d{3,}|[a-z0-9_-]{28,}|我的|本人|这笔|帮我查|尾号|密码|验证码|密钥|私钥|\b(?:my|password|otp|token|secret)\b/i.test(text)) return;
  return text;
}

function createKnowledgeContext(searchKnowledge, readKnowledge) {
  let prefetched;
  const candidates = new Set();
  const reads = new Set();
  const results = [];
  const batches = new Map();
  const searchesByTerms = new Set();
  const content = (data) => [{ type: "text", text: JSON.stringify(data) }];
  const error = (code, message) => ({ content: content({ error: code, message }),
    details: { executionStatus: code === "knowledge_not_found" ? "empty" : "validation_failed", errorCode: code } });

  return {
    get used() { return !!prefetched || results.length > 0; },
    get refs() { return [...reads]; },
    get prefetched() { return prefetched; },
    async loadQa(ref, question, signal) {
      const page = await readKnowledge({ ref, offset: 0, limit: 1200 }, signal);
      // 获取引用与读取之间，运营可能已经修改标题或停用条目。
      if (page.error || qaTitleHash(page.title) !== qaTitleHash(question)) return;
      this.usePassage(page, "exact_qa");
    },
    usePassage(page, source = page.source ?? "preflight") {
      prefetched = { ...page, source };
      candidates.add(page.ref);
      reads.add(page.ref);
    },
    plan(calls) {
      batches.clear();
      const searches = calls.filter(call => call.name === searchTool.name);
      if (searches.length < 2 || calls.some(call => call.name === "read_knowledge")) return;
      // 业务工具可与搜索同时执行。合并搜索时仅第一条回执携带正文。
      const terms = new Set();
      for (const call of searches) {
        let args;
        try {
          args = validateToolArguments(searchTool, call);
        } catch {
          return; // 交回 Pi 逐个校验并返回具体的参数错误。
        }
        for (const term of [args.query, ...(args.keywords ?? [])]) terms.add(term.trim());
        if (terms.size > maxSearchTerms) return;
      }
      searches.forEach(({ id }, i) => batches.set(id, i ? [] : [...terms]));
    },
    async execute(name, parameters, signal, callId) {
      const { ref, offset = 0, limit = 1200 } = parameters;
      const search = name === searchTool.name;
      if (!search && !candidates.has(ref)) {
        return error("invalid_ref", "请先使用 search_knowledge 搜索，并使用本轮返回的 ref。");
      }
      let result;
      let keywordCount;
      let searchKey;
      if (search) {
        const terms = batches.get(callId) ?? searchTerms(parameters);
        if (!terms.length) return { content: content({ merged: "见本批首次检索结果" }), details: { executionStatus: "merged" } };
        keywordCount = terms.length;
        searchKey = JSON.stringify(terms);
        if (searchesByTerms.has(searchKey)) {
          return { content: content({ message: "相同搜索已返回正文，请直接使用或换词补搜。" }),
            details: { executionStatus: "reused", keywordCount } };
        }
        const [query, ...keywords] = terms;
        result = await searchKnowledge({ query, keywords: keywords.length ? keywords : undefined }, signal);
      } else {
        const covered = [prefetched, ...results.flat()].find(page => page?.ref === ref && page.offset <= offset
          && (page.nextOffset === null ? offset < page.offset + page.excerpt.length : page.nextOffset >= offset + limit));
        if (covered) {
          reads.add(ref);
          return { content: content({ ref, nextOffset: covered.nextOffset, message: "已返回该段正文，请直接使用。" }), details: { executionStatus: "reused" } };
        }
        result = await readKnowledge({ ref, offset, limit }, signal);
      }
      if (result.error === "invalid_request") return error(result.error, "请修正关键词或读取范围后重试。");
      if (result.error === "knowledge_not_found") {
        searchesByTerms.clear();
        candidates.delete(ref);
        reads.delete(ref);
        if (prefetched?.ref === ref) prefetched = undefined;
        // 条目失效或读取越界时撤回已取片段，要求重新搜索。
        for (const [i, prior] of results.entries()) {
          if (Array.isArray(prior)) results[i] = prior.filter((hit) => hit.ref !== ref);
          else if (prior.ref === ref) results[i] = result;
        }
        return error(result.error, "条目不可用或已超出正文范围，请重新搜索，勿沿用旧内容。");
      }
      if (search) {
        if (!result.length) return { content: content([]), details: { executionStatus: "empty", keywordCount, hitCount: 0 } };
        searchesByTerms.add(searchKey);
        if (result[0].source === "semantic_qa") reads.add(result[0].ref);
        for (const hit of result) candidates.add(hit.ref);
      } else {
        reads.add(ref);
      }
      // Pi 会话只持有占位，实际片段仅在本轮推理时填入，避免进入压缩摘要。
      const knowledgeIndex = results.push(result) - 1;
      return { content: content({ temporary: true }), details: { knowledgeIndex, keywordCount, hitCount: search ? result.length : 1 } };
    },
    prepare(context) {
      if (!results.length) return context;
      const messages = context.messages.map((message) => {
        const index = message.details?.knowledgeIndex;
        if (message.role !== "toolResult" || index == null) return message;
        return { ...message, content: content(results[index]) };
      });
      return { ...context, messages };
    },
  };
}

// HTTP 请求并发执行，按模型调用顺序交给引用与追问逻辑，避免网络时序改变上次选中的对象。
function orderedReads() {
  const waiting = [];
  let active = 0;
  let previous = Promise.resolve();
  return async (signal, fetch) => {
    const before = previous;
    const done = Promise.withResolvers();
    previous = done.promise;
    if (active === 4) await new Promise(resolve => waiting.push(resolve));
    else active++;
    try {
      signal.throwIfAborted();
      return await fetch();
    } finally {
      if (waiting.length) waiting.shift()();
      else active--;
      await before;
      done.resolve();
    }
  };
}

export function createTurnTools({ config, fetchTool, searchKnowledge, readKnowledge, signal, previous, conversationId, question = "" }) {
  const enabled = (name) => [config.platform, config.tenant].every(({ toolNames }) => toolNames?.includes(name) ?? true);
  const context = createQueryContext({ previous, conversationId, question, enabled });
  const references = new Map();
  let failure;
  let usedPrivateData = false;
  let currentList;
  let currentSelection;
  const shouldPrefetch = !previous?.carried && !config.tenant.matchedQaRef && followsSelection(context.hint, question);
  const read = orderedReads();
  const knowledge = createKnowledgeContext((args, sig) => read(sig, () => searchKnowledge(args, sig)), readKnowledge);
  const available = clientTools.filter(({ name }) => enabled(name));
  if (config.tenant.knowledgeEnabled) available.push(...knowledgeTools);
  const definitions = available.map((tool) => ({
    ...tool,
    async execute(callId, args, toolSignal) {
      const parameters = Object.fromEntries(Object.entries(args).filter(([, value]) => value != null));
      try {
        const scopedSignal = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
        if (!isClientTool(tool.name)) return await knowledge.execute(tool.name, parameters, scopedSignal, callId);
        usedPrivateData = true;
        const reused = currentList && tool.name === context.hint.listTool && !Object.keys(parameters).length;
        const data = await read(scopedSignal, () => reused ? currentList : fetchTool(tool.name, parameters, scopedSignal));
        if (tool.name === TRADING && parameters.accountRef && data?.accountRef !== parameters.accountRef) {
          throw new RequestError(403, "account_access_denied");
        }
        const key = JSON.stringify([tool.name, parameters]);
        const ids = [...new Set([...(references.get(key)?.ids ?? []), ...resultIds(data)])];
        const reference = { tool: tool.name, parameters, ids };
        if (isInbox(tool.name, parameters)) reference.inboxFiltered = true;
        references.set(key, reference);
        const projection = modelData(tool.name, parameters, data);
        context.record(tool.name, parameters, projection);
        const content = JSON.stringify(projection, tool.name === TRADING ? undefined : maskFundAccount);
        const rows = Array.isArray(data) ? data : data?.rows;
        const hitCount = Array.isArray(rows) ? rows.length : Number(data != null);
        return { content: [{ type: "text", text: content }],
          details: { executionStatus: reused ? "reused" : hitCount ? "success" : "empty", hitCount } };
      } catch (error) {
        failure ??= error instanceof RequestError ? error : new RequestError(503, "crm_unavailable");
        throw failure;
      }
    },
  }));

  return {
    definitions,
    previousQuery: context.hint,
    shouldPrefetch,
    async prefetchSelection() {
      if (!shouldPrefetch) return;
      const tool = context.hint.listTool;
      currentList = await fetchTool(tool, {}, signal);
      const { match } = context.listSelection(tool, currentList);
      if (!match) return;
      usedPrivateData = true;
      currentSelection = tool === TRADING ? { accountRef: match.accountRef } : { walletId: match.id };
      references.set(JSON.stringify([tool, {}]), { tool, parameters: {}, ids: resultIds([match]) });
    },
    get reasoningQuery() { return currentSelection ? { ...context.hint, currentSelection } : context.hint; },
    get query() { return context.query; },
    get usesPrivateData() { return usedPrivateData; },
    knowledge,
    get failure() { return failure; },
    get references() { return [...references.values()]; },
  };
}
