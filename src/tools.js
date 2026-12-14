import { RequestError } from "./errors.js";
import clientTools from "./mcp-tools.js";

const TRADING = "get_trading_accounts";
const clientToolNames = new Set(clientTools.map(({ name }) => name));

export function isClientTool(name) {
  return clientToolNames.has(name);
}

// Only catalog-defined filter names may appear in diagnostics.
export function toolQueryType(name, type) {
  const tool = clientTools.find((item) => item.name === name);
  return tool?.parameters.properties.type?.enum?.includes(type) ? type : undefined;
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

export function createTurnTools({ config, fetchTool, signal }) {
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
        if (tool.name === TRADING && parameters.accountRef && data?.accountRef !== parameters.accountRef) {
          throw new RequestError(403, "account_access_denied");
        }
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

  return {
    definitions,
    get usesPrivateData() { return usedPrivateData; },
    get failure() { return failure; },
    get references() { return [...references.values()]; },
  };
}
