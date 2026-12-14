import { RequestError } from "./errors.js";
import clientTools from "./mcp-tools.js";

const WALLET = "get_wallets";
const TRADING = "get_trading_accounts";
const clientToolNames = new Set(clientTools.map(({ name }) => name));

export function isClientTool(name) {
  return clientToolNames.has(name);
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

function balanceText(kind, { suffix, currency, balance, dataTime }) {
  const account = kind === "wallet" ? "钱包" : suffix ? `尾号 ${suffix} 的交易账户` : "交易账户";
  const text = balance == null ? `${account}暂无余额数据。` : `${account}余额为 ${currency} ${balance}。`;
  return dataTime ? `${text}数据时间为 ${dataTime}。` : text;
}

function choicesText(options, prompt) {
  return `${prompt}：${options.join("，或")}。`;
}

const discussion = /对比|比较|解释|什么是|是什么|什么意思|定义|概念|含义|(?:怎么|如何)(?:查|看)|\b(?:compare|explain|define|definition|meaning|how (?:to|do I|can I))\b/i;
const lookup = /查|看看|看一下|显示|多少|还剩|我的|本人|当前|现在|\b(?:check|show|look up|how much|my|current)\b/i;
const balanceLabel = /^(?:(?:交易)?账户|账号|钱包|(?:account|wallet) )?(?:余额|balance)[?？]*$/i;
const shortFollowUp = /^[这那](?:一?个)?(?:交易账户|账户|账号|钱包)(?:现在|当前)?(?:还有|剩下|剩余)多少[？?。]*$/;

function balanceIntent(question) {
  const implicit = shortFollowUp.test(question);
  if (!implicit && !/余额|\bbalances?\b/i.test(question)) return null;
  if (discussion.test(question)) return null;
  const suffix = question.match(/(?:尾号|ending in)\s*[:：]?\s*(\d{4})(?!\d)/i)?.[1];
  if (!suffix && !lookup.test(question) && !balanceLabel.test(question)) return null;

  const wallet = /钱包|\bwallets?\b/i.test(question);
  const trading = /账户|账号|尾号|\b(?:accounts?|ending in)\b/i.test(question);
  const kind = wallet === trading ? null : wallet ? "wallet" : "trading";
  const currency = question.replaceAll("美元", "USD").replaceAll("欧元", "EUR").replaceAll("港币", "HKD")
    .match(/\b[A-Z]{3,6}\b/)?.[0];
  const explicitSelection = suffix || (wallet && currency);
  const followUp = !explicitSelection && !(wallet && trading) && /[这那]|\b(?:its?|that)\b/i.test(question);
  return { kind, implicit, followUp, suffix, currency };
}

async function directBalance(intent, previous, fetchBalances, enabled) {
  const selected = intent.followUp && (!intent.kind || intent.kind === previous?.kind) ? previous : null;
  const kind = intent.kind ?? selected?.kind;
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
  // 历史选择只用于筛选本次重新获取的授权账户。
  const matches = (await fetchBalances(kind)).filter((row) =>
    (!selected || row.id === selected.id)
    && (!intent.suffix || row.suffix === intent.suffix)
    && (kind !== "wallet" || !intent.currency || row.currency === intent.currency));
  if (matches.length === 0) {
    return { text: "没有找到当前有权查看的余额记录。" };
  }
  const visible = matches.slice(0, 12);
  const references = [{ tool, parameters: {}, ids: visible.map(({ id }) => id) }];
  if (matches.length > 1) {
    const options = visible.map(({ suffix, currency }) => kind === "wallet"
      ? `查询我的 ${currency} 钱包余额` : `查询尾号 ${suffix} 的交易账户余额`);
    const counts = new Map();
    for (const option of options) counts.set(option, (counts.get(option) ?? 0) + 1);
    const uniqueOptions = options.filter((option) => counts.get(option) === 1);
    if (uniqueOptions.length === 0) return { text: "有多条记录匹配，请到相应的账户页面确认。" };
    const note = uniqueOptions.length < matches.length ? "这里只列出可区分的记录，请到相应账户页面查看更多。" : "";
    return { text: choicesText(uniqueOptions, "请选择要查询的账户") + note, references };
  }
  const match = kind === "trading" ? await fetchBalances(kind, matches[0].id) : matches[0];
  return {
    text: balanceText(kind, match),
    references,
    selected: { kind, id: match.id },
  };
}

const accountFields = new Set(["account", "inAccount", "outAccount"]);

function modelData(name, parameters, data) {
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

export function createTurnTools({ question, config, fetchTool, signal }) {
  const intent = balanceIntent(question.trim());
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
        const content = JSON.stringify(modelData(tool.name, parameters, data), (key, value) =>
          accountFields.has(key) && value != null && !String(value).startsWith("***") ? "***" + String(value).slice(-4) : value);
        return { content: [{ type: "text", text: content }], details: {} };
      } catch (error) {
        failure ??= error instanceof RequestError ? error : new RequestError(503, "crm_unavailable");
        throw failure;
      }
    },
  }));

  const fetchBalances = async (kind, accountRef) => {
    const data = await fetchTool(kind === "wallet" ? WALLET : TRADING, accountRef ? { accountRef } : {}, signal);
    if (accountRef && data?.accountRef !== accountRef) throw new RequestError(403, "account_access_denied");
    const entry = (row) => ({
      id: String(kind === "wallet" ? row.id : row.accountRef), suffix: row.account?.slice(-4) ?? null,
      currency: row.currency, balance: row.balance, dataTime: row.dataTime ?? null,
    });
    return accountRef ? entry(data) : data.map(entry);
  };

  return {
    definitions,
    needsPrevious: intent?.followUp ?? false,
    get usesPrivateData() { return usedPrivateData; },
    get failure() { return failure; },
    get references() { return [...references.values()]; },
    directReply(previous) {
      if (!intent || (intent.implicit && !previous)) return null;
      return directBalance(intent, previous, fetchBalances, enabled);
    },
  };
}
