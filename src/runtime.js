import { createPool } from "mysql2/promise";
import { AgentStore } from "./store.js";
import { createOpenRouter } from "./models.js";
import { createUpstreams } from "./upstreams.js";

function required(environment, name) {
  if (!environment[name]?.trim()) throw new Error(`Missing ${name}`);
  return environment[name];
}

export function deploymentBinding(environment = process.env) {
  const saasTenantId = required(environment, "SAAS_TENANT_ID");
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(saasTenantId)) throw new Error("Invalid SAAS_TENANT_ID");
  return { saasTenantId, databaseUrl: required(environment, "DATABASE_URL") };
}

export function createRuntime(environment = process.env) {
  const config = {
    gatewayToken: required(environment, "GATEWAY_TOKEN"),
    ...deploymentBinding(environment),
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
