import { createPool } from "mysql2/promise";
import { AgentStore } from "./store.js";
import { createOpenRouter } from "./models.js";
import { createUpstreams } from "./upstreams.js";

function required(environment, name) {
  if (!environment[name]?.trim()) throw new Error(`Missing ${name}`);
  return environment[name];
}

function deploymentBinding(environment = process.env) {
  const saasTenantCode = required(environment, "SAAS_TENANT_CODE");
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(saasTenantCode)) throw new Error("Invalid SAAS_TENANT_CODE");
  return { saasTenantCode, databaseUrl: required(environment, "DATABASE_URL") };
}

export async function createRuntime(environment = process.env) {
  const config = {
    ...deploymentBinding(environment),
    crmUrl: required(environment, "CRM_ADAPTER_URL"),
    saasUrl: required(environment, "SAAS_ADAPTER_URL"),
    saasToken: required(environment, "SAAS_ADAPTER_TOKEN"),
    routerUrl: environment.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1",
    routerKey: required(environment, "OPENROUTER_API_KEY"),
    host: environment.HOST ?? "127.0.0.1",
    port: Number(environment.PORT ?? 8092),
  };
  const pool = createPool({ uri: config.databaseUrl, connectTimeout: 5000, connectionLimit: 10, queueLimit: 50 });
  const store = new AgentStore(pool);
  try {
    config.crmToken = await store.clientToken();
    return { config, pool, store, upstreams: createUpstreams(config),
      router: createOpenRouter(config.routerUrl, config.routerKey) };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
