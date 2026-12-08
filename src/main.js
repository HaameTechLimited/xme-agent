import { createHttpServer } from "./http.js";
import { createRuntime } from "./runtime.js";
import { createTurnService } from "./turn.js";

const runtime = createRuntime();
const { store, config, pool } = runtime;
let gatewayToken;
try {
  await store.ready();
  gatewayToken = await store.gatewayToken();
} catch (error) {
  await pool.end();
  console.error("xme_agent_start_failed", error.code ?? error.name);
  process.exitCode = 1;
}

if (!process.exitCode) {
  const server = createHttpServer({ store, turns: createTurnService(runtime), gatewayToken });
  server.listen(config.port, config.host, () => console.info("xme_agent_listening", config.port));

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
      server.close(() => void pool.end());
      setTimeout(() => server.closeAllConnections(), 90000).unref();
    });
  }
}
