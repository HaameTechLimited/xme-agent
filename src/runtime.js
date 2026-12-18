import { createPool } from "mysql2/promise";
import { defaults } from "./config/defaults.js";
import { loadEnvironment, runtimeConfig } from "./config/index.js";
import { AgentStore } from "./store.js";
import { createOpenRouter } from "./models.js";
import { createUpstreams } from "./upstreams.js";

export function createAgentPool(options) {
  const pool = createPool({ ...defaults.pool, ...options });
  pool.on("connection", (connection) => {
    connection.query("SET SESSION time_zone = '+00:00'", (error) => {
      if (error) connection.destroy();
    });
  });
  return pool;
}

export async function createRuntime(environment = loadEnvironment()) {
  const { database, ...config } = runtimeConfig(environment);
  const pool = createAgentPool(database);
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
