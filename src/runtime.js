import { createPool } from "mysql2/promise";
import { AgentStore } from "./store.js";
import { createOpenRouter } from "./models.js";
import { createUpstreams } from "./upstreams.js";

function required(environment, name) {
  if (!environment[name]?.trim()) throw new Error(`Missing ${name}`);
  return environment[name];
}

export function createAgentPool(uri) {
  const pool = createPool({ uri, timezone: "Z", connectTimeout: 5000, connectionLimit: 10, queueLimit: 50 });
  pool.on("connection", (connection) => {
    connection.query("SET SESSION time_zone = '+00:00'", (error) => {
      if (error) connection.destroy();
    });
  });
  return pool;
}

export async function createRuntime(environment = process.env) {
  const config = {
    databaseUrl: required(environment, "DATABASE_URL"),
    crmClientUrl: required(environment, "CRM_CLIENT_URL"),
    saasUrl: required(environment, "HCS_SAAS_URL"),
    saasToken: required(environment, "HCS_SAAS_XME_AGENT_SERVICE_TOKEN"),
    routerUrl: environment.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1",
    routerKey: required(environment, "OPENROUTER_API_KEY"),
    host: environment.HOST ?? "127.0.0.1",
    port: Number(environment.PORT ?? 8092),
  };
  const pool = createAgentPool(config.databaseUrl);
  const store = new AgentStore(pool);
  try {
    Object.assign(config, await store.internalConfig());
    return { config, pool, store, upstreams: createUpstreams(config),
      router: createOpenRouter(config.routerUrl, config.routerKey) };
  } catch (error) {
    await pool.end();
    throw error;
  }
}
