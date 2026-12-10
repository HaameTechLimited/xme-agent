import { RequestError } from "./errors.js";

const tradingWords = /账户|账号|尾号|account|ending in/i;
const walletWords = /钱包|wallet/i;
const balanceWords = /余额|balance/i;
const comparisonWords = /对比|比较|解释|compare|explain/i;
const conceptWords = /什么是|是什么|什么意思|定义|概念|含义|(?:怎么|如何)(?:查|看)|\b(?:define|definition|meaning)\b/i;
const balanceDefinition = /\bwhat(?: is|'s) (?:an? )?(?:account )?balance[?.!]*$/i;
const balanceLookupWords = /查|看看|看一下|显示|多少|还剩|我的|本人|当前|现在|\b(?:check|show|look up|how much|my|current)\b/i;
const balanceShortcut = /^(?:(?:(?:交易)?账户|账号|钱包)?余额|(?:(?:account|wallet) )?balance)[?？]*$/i;
const followUpWords = /这(?:个|一)?|那(?:个|一)?|\bit\b|\bthat\b/i;
const accountSuffix = /(?:尾号|ending in)\s*[:：]?\s*(\d{4})(?!\d)/i;

const string = { type: "string" };
const integer = { type: "integer" };
const choice = (...values) => ({ enum: values, default: values[0] });
const page = { pageNum: { ...integer, minimum: 1, default: 1 }, pageSize: { ...integer, minimum: 1, maximum: 100, default: 20 } };
const dates = {
  startTime: { ...string, description: "yyyy-MM-dd HH:mm:ss，和 endTime 成对传入" },
  endTime: { ...string, description: "yyyy-MM-dd HH:mm:ss，和 startTime 成对传入" },
};
const WALLET = "get_wallets";
const TRADING = "get_trading_accounts";
const clientTools = [
  [WALLET, "查询本人钱包列表和各币种余额，返回钱包 ID。"],
  [TRADING, "查询本人交易账户列表、余额和净值，返回账户 ID。"],
  ["get_trading_details", "查询本人账户的历史成交、持仓或挂单。history 使用平台时间并传入起止时间，positions 和 pending 仅支持 MT4/MT5。",
    { ...page, ...dates, accountId: string, type: choice("history", "positions", "pending") }, ["accountId"]],
  ["get_fund_audit_records", "查询本人的入金、出金或内部转账审核记录，时间使用 CRM 时区。",
    { ...page, ...dates, type: choice("deposit", "withdraw", "transfer"), status: integer }, ["type"]],
  ["get_payment_orders", "查询本人的支付订单记录，时间使用 CRM 时区。",
    { ...page, ...dates, status: integer, orderId: string }],
  ["get_fund_flows", "查询本人的钱包或交易账户流水。trading 必须带账户 ID，wallet 可按钱包 ID 筛选。钱包使用 CRM 时区，交易使用交易平台时间。",
    { ...page, ...dates, type: choice("wallet", "trading"), walletId: string, accountId: string }, ["type"]],
  ["get_messages_and_announcements", "只读查询本人的站内信和可见公告。",
    { ...page, type: choice("messages", "announcements"), isRead: { ...integer, enum: [0, 1] }, language: string }],
  ["get_user_profile", "查询本人脱敏资料或最近一次成功登录。KYC 和历史登录请前往 Haame 个人中心。",
    { type: { ...string, enum: ["profile", "login_activity"] } }, ["type"]],
].map(([name, description, properties = {}, required = []]) => ({
  name, label: name, description, parameters: { type: "object", properties, required, additionalProperties: false },
}));
const clientToolNames = new Set(clientTools.map(({ name }) => name));

export function isClientTool(name) {
  return clientToolNames.has(name);
}

export function resultIds(data) {
  const rows = Array.isArray(data) ? data : data?.rows ?? [];
  return rows.flatMap(({ id, ticket, deal, positionId }) => {
    if (id != null) return [String(id)];
    if (ticket != null || deal != null || positionId != null) return [JSON.stringify([ticket, deal, positionId])];
    return [];
  });
}

function balanceText(kind, { suffix, currency, balance, dataTime }) {
  const account = kind === "wallet" ? "钱包" : suffix ? `尾号 ${suffix} 的交易账户` : "交易账户";
  const text = balance == null ? `${account}暂无余额数据。` : `${account}余额为 ${currency} ${balance}。`;
  return dataTime ? `${text}数据时间为 ${dataTime}。` : text;
}

function choicesText(options, prompt) {
  return `${prompt}：${options.join("，或")}。`;
}

export function replyText(result) {
  const text = result?.text ?? "";
  const card = result?.card;
  // Older conversations stored balance and clarification results as cards.
  if (card?.type === "clarification") {
    return choicesText(card.options, text ? `${text}可选项` : "请选择要查询的余额");
  }
  if (card?.type === "wallet_balance" || card?.type === "trading_balance") {
    const kind = card.type === "wallet_balance" ? "wallet" : "trading";
    return card.items.map((item) => balanceText(kind, item)).join("\n");
  }
  return text;
}

function balanceIntent(question) {
  if (conceptWords.test(question) || balanceDefinition.test(question)) return null;
  if (comparisonWords.test(question) && (balanceWords.test(question) || tradingWords.test(question) || walletWords.test(question))) {
    return "comparison";
  }
  const namedBalance = balanceWords.test(question) && (balanceLookupWords.test(question) || accountSuffix.test(question));
  if (namedBalance || balanceShortcut.test(question.trim())) {
    return "direct";
  }
  return null;
}

async function directBalance(question, previous, fetchBalances, enabled) {
  const wallet = walletWords.test(question);
  const trading = tradingWords.test(question);
  const usePrevious = previous && followUpWords.test(question) && !accountSuffix.test(question)
    && (!wallet || previous.kind === "wallet") && (!trading || previous.kind === "trading");
  const kind = usePrevious ? previous.kind : wallet === trading ? null : wallet ? "wallet" : "trading";
  const tool = kind === "wallet" ? WALLET : TRADING;
  if ((!enabled(WALLET) && !enabled(TRADING)) || (kind && !enabled(tool))) {
    return { text: "当前未开放此项查询。" };
  }
  if (!kind) {
    const options = [];
    if (enabled(WALLET)) options.push("查询我的钱包余额");
    if (enabled(TRADING)) options.push("查询我的交易账户余额");
    return { text: choicesText(options, "请选择要查询的余额") };
  }
  let matches = await fetchBalances(kind);
  const suffix = question.match(accountSuffix)?.[1];
  if (usePrevious) matches = matches.filter(({ id }) => id === previous.id);
  if (kind === "trading" && suffix) matches = matches.filter((account) => account.suffix === suffix);
  if (kind === "wallet") {
    const currency = question.replaceAll("美元", "USD").replaceAll("欧元", "EUR").replaceAll("港币", "HKD")
      .match(/\b[A-Z]{3,6}\b/)?.[0];
    if (currency) matches = matches.filter((account) => account.currency === currency);
  }
  if (matches.length === 0) {
    return { text: "没有找到当前有权查看的余额记录。" };
  }
  const references = [{ tool, parameters: {}, ids: matches.slice(0, 12).map(({ id }) => id) }];
  if (matches.length > 1) {
    const options = matches.slice(0, 12).map(({ suffix, currency }) => kind === "wallet"
      ? `查询我的 ${currency} 钱包余额` : `查询尾号 ${suffix} 的交易账户余额`);
    const counts = new Map();
    for (const option of options) counts.set(option, (counts.get(option) ?? 0) + 1);
    const uniqueOptions = options.filter((option) => counts.get(option) === 1);
    if (uniqueOptions.length === 0) return { text: "有多条记录匹配，请到相应的账户页面确认。" };
    const note = uniqueOptions.length < matches.length ? "这里只列出可区分的记录，请到相应账户页面查看更多。" : "";
    return { text: choicesText(uniqueOptions, "请选择要查询的账户") + note, references };
  }
  const [match] = matches;
  return {
    text: balanceText(kind, match),
    references,
    selected: { kind, id: match.id, suffix: match.suffix, currency: match.currency },
  };
}

const accountFields = new Set(["account", "inAccount", "outAccount"]);

export function createTurnTools({ question, config, fetchTool, signal }) {
  const enabled = (name) => [config.platform, config.tenant].every(({ toolNames }) => toolNames?.includes(name) ?? true);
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
        const key = JSON.stringify([tool.name, parameters]);
        const ids = [...new Set([...(references.get(key)?.ids ?? []), ...resultIds(data)])];
        references.set(key, { tool: tool.name, parameters, ids });
        const content = JSON.stringify(data, (key, value) =>
          accountFields.has(key) && value != null ? "***" + String(value).slice(-4) : value);
        return { content: [{ type: "text", text: content }], details: {} };
      } catch (error) {
        failure ??= error instanceof RequestError ? error : new RequestError(503, "crm_unavailable");
        throw failure;
      }
    },
  }));

  const fetchBalances = async (kind) => {
    const data = await fetchTool(kind === "wallet" ? WALLET : TRADING, {}, signal);
    return data.map(({ id, account, currency, balance, dataTime }) => ({
      id: String(id), suffix: account ? String(account).slice(-4) : null, currency, balance, dataTime: dataTime ?? null,
    }));
  };

  return {
    definitions,
    get usesPrivateData() { return usedPrivateData; },
    get failure() { return failure; },
    get references() { return [...references.values()]; },
    directReply(previous) {
      return balanceIntent(question) === "direct" ? directBalance(question, previous, fetchBalances, enabled) : null;
    },
  };
}
