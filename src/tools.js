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

function createBalanceTool({ fetchBalances, signal, references, onFailure }) {
  return {
    ...comparisonTool,
    async execute(_callId, { kind, suffix, currency }, toolSignal) {
      try {
        const scopedSignal = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
        const matches = (await fetchBalances(kind, scopedSignal)).filter((account) =>
          (!suffix || account.suffix === suffix) && (!currency || account.currency === currency)).slice(0, 12);
        for (const { ref } of matches) references.set(`${kind}/${ref}`, { kind, ref });
        return { content: [{ type: "text", text: JSON.stringify(matches.map(visibleBalance)) }], details: {} };
      } catch (error) {
        const failure = error instanceof RequestError && error.code !== "crm_unavailable"
          ? error : new RequestError(503, "crm_balance_unavailable");
        onFailure(failure);
        throw failure;
      }
    },
  };
}

export function createTurnTools({ question, config, fetchBalances, signal }) {
  const intent = balanceIntent(question);
  // Omitted tool lists preserve the balance capability for older configurations.
  const enabled = [config.platform, config.tenant].every(({ toolNames }) => toolNames?.includes(comparisonTool.name) ?? true);
  const references = new Map();
  let failure;
  const definitions = enabled && intent === "comparison" ? [createBalanceTool({
    fetchBalances, signal, references, onFailure(error) { failure = error; },
  })] : [];

  return {
    definitions,
    usesPrivateData: definitions.length > 0,
    get failure() { return failure; },
    get references() { return [...references.values()]; },

    async directReply(previous) {
      if (!intent) return null;
      if (!enabled) return { text: "当前未开放此项查询。" };
      return intent === "direct" ? directBalance(question, previous, fetchBalances) : null;
    },
  };
}
