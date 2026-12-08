import { createPool } from "mysql2/promise";
import { AgentStore } from "./store.js";
import { createOpenRouter } from "./models.js";
import { createUpstreams } from "./upstreams.js";

function required(environment, name) {
  if (!environment[name]?.trim()) throw new Error(`Missing ${name}`);
  return environment[name];
}

export function createRuntime(environment = process.env) {
  const config = {
    gatewayToken: required(environment, "GATEWAY_TOKEN"),
    databaseUrl: required(environment, "DATABASE_URL"),
    crmUrl: required(environment, "CRM_ADAPTER_URL"),
    crmToken: required(environment, "CRM_ADAPTER_TOKEN"),
    saasUrl: required(environment, "SAAS_ADAPTER_URL"),
    saasToken: required(environment, "SAAS_ADAPTER_TOKEN"),
    routerUrl: environment.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1",
    routerKey: required(environment, "OPENROUTER_API_KEY"),
    host: environment.HOST ?? "127.0.0.1",
    port: Number(environment.PORT ?? 8092),
  };
  const pool = createPool({ uri: config.databaseUrl, connectTimeout: 5000, connectionLimit: 10, queueLimit: 50 });
  return { config, pool, store: new AgentStore(pool), upstreams: createUpstreams(config),
    router: createOpenRouter(config.routerUrl, config.routerKey) };
}
