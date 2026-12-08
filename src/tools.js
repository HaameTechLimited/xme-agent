import { RequestError } from "./errors.js";

const tradingWords = /账户|账号|尾号|account|ending in/i;
const walletWords = /钱包|wallet/i;
const balanceWords = /余额|balance/i;
const comparisonWords = /对比|比较|解释|compare|explain/i;
const followUpWords = /这(?:个|一)?|那(?:个|一)?|\bit\b|\bthat\b/i;
const accountSuffix = /(?:尾号|ending in)\s*[:：]?\s*(\d{4})(?!\d)/i;

const comparisonTool = {
  name: "get_balance_summary",
  label: "查询本人余额摘要",
  description: "读取本人可见的钱包或交易账户余额。如果已知尾号或币种，使用对应筛选条件。",
  parameters: {
    type: "object",
    properties: {
      kind: { enum: ["trading", "wallet"] },
      suffix: { type: "string", pattern: "^\\d{1,4}$" },
      currency: { type: "string", pattern: "^[A-Z0-9]{2,12}$" },
    },
    required: ["kind"],
    additionalProperties: false,
  },
};

function visibleBalance({ suffix, currency, balance, dataTime }) {
  return { suffix, currency, balance, dataTime };
}

function isComparison(question) {
  return comparisonWords.test(question) && (balanceWords.test(question) || tradingWords.test(question) || walletWords.test(question));
}

async function directBalance(question, previous, fetchBalances) {
  const wallet = walletWords.test(question);
  const trading = tradingWords.test(question);
  const usePrevious = previous && followUpWords.test(question) && !accountSuffix.test(question)
    && (!wallet || previous.kind === "wallet") && (!trading || previous.kind === "trading");
  const kind = usePrevious ? previous.kind : wallet === trading ? null : wallet ? "wallet" : "trading";
  if (!kind) {
    return { card: { type: "clarification", options: ["查询我的钱包余额", "查询我的交易账户余额"] } };
  }
  let matches = await fetchBalances(kind);
  const suffix = question.match(accountSuffix)?.[1];
  if (usePrevious) matches = matches.filter(({ ref }) => ref === previous.ref);
  if (kind === "trading" && suffix) matches = matches.filter((account) => account.suffix === suffix);
  if (kind === "wallet") {
    const currency = question.replaceAll("美元", "USD").replaceAll("欧元", "EUR").replaceAll("港币", "HKD")
      .match(/\b[A-Z]{3,6}\b/)?.[0];
    if (currency) matches = matches.filter((account) => account.currency === currency);
  }
  if (matches.length === 0) {
    return { text: "没有找到当前有权查看的余额记录。" };
  }
  const references = matches.slice(0, 12).map(({ ref }) => ({ kind, ref }));
  if (matches.length > 1) {
    const options = matches.slice(0, 12).map(({ suffix, currency }) => kind === "wallet"
      ? `查询我的 ${currency} 钱包余额` : `查询尾号 ${suffix} 的交易账户余额`);
    const counts = new Map();
    for (const option of options) counts.set(option, (counts.get(option) ?? 0) + 1);
    const uniqueOptions = options.filter((option) => counts.get(option) === 1);
    if (uniqueOptions.length === 0) return { text: "有多条记录匹配，请到相应的账户页面确认。" };
    return {
      text: uniqueOptions.length < matches.length ? "这里只列出可区分的记录，请到相应账户页面查看更多。" : "请选择要查询的账户。",
      card: { type: "clarification", options: uniqueOptions },
      references,
    };
  }
  return {
    text: "已查询当前余额。",
    card: { type: kind === "wallet" ? "wallet_balance" : "trading_balance", items: matches.map(visibleBalance) },
    references,
    selected: { ...references[0], suffix: matches[0].suffix, currency: matches[0].currency },
  };
}

const toolRegistry = [
  {
    definition: comparisonTool,
    matches: (question) => balanceWords.test(question) || isComparison(question),
    shouldOffer: isComparison,
    directReply: directBalance,
    usesPrivateData: true,
    async execute({ kind, suffix, currency }, fetchBalances, signal, references) {
      try {
        const matches = (await fetchBalances(kind, signal)).filter((account) =>
          (!suffix || account.suffix === suffix) && (!currency || account.currency === currency)).slice(0, 12);
        for (const { ref } of matches) references.set(`${kind}/${ref}`, { kind, ref });
        return { content: [{ type: "text", text: JSON.stringify(matches.map(visibleBalance)) }], details: {} };
      } catch {
        throw new RequestError(503, "crm_balance_unavailable");
      }
    },
  },
];

// Callers that predate tool configuration keep their original balance capability.
const legacyTools = [comparisonTool.name];

export function createTurnTools({ question, config, fetchBalances, signal }) {
  const matching = toolRegistry.filter(({ matches }) => matches(question));
  const platformNames = config.platform.toolNames ?? legacyTools;
  const tenantNames = config.tenant.toolNames ?? legacyTools;
  const enabled = matching.filter(({ definition: { name } }) => platformNames.includes(name) && tenantNames.includes(name));
  const offered = enabled.filter(({ shouldOffer }) => shouldOffer(question));
  const references = new Map();
  let failure;
  const definitions = offered.map(({ definition, execute }) => ({
    ...definition,
    async execute(_callId, args, toolSignal) {
      try {
        return await execute(args, fetchBalances, toolSignal ? AbortSignal.any([signal, toolSignal]) : signal, references);
      } catch (error) {
        failure = error;
        throw error;
      }
    },
  }));

  return {
    definitions,
    usesPrivateData: offered.some(({ usesPrivateData }) => usesPrivateData),
    get failure() { return failure; },
    get references() { return [...references.values()]; },

    async directReply(previous) {
      if (matching.length > 0 && enabled.length === 0) return { text: "当前未开放此项查询。" };
      for (const item of enabled) {
        if (item.shouldOffer(question)) continue;
        const result = await item.directReply(question, previous, fetchBalances);
        if (result) return result;
      }
      return null;
    },
  };
}
