import { RequestError } from "./errors.js";
import { createHttpServer } from "./http.js";
import { createRuntime } from "./runtime.js";
import { startUsageReporting } from "./usage.js";
import { createTurnService } from "./turn.js";

let runtime;
let gatewayToken;
try {
  runtime = await createRuntime();
  await runtime.store.ready();
  gatewayToken = await runtime.store.gatewayToken();
  if (gatewayToken === runtime.config.crmToken) throw new RequestError(503, "xme_service_tokens_reused");
} catch (error) {
  await runtime?.pool.end();
  console.error("xme_agent_start_failed", error.code ?? error.name);
  process.exitCode = 1;
}

if (!process.exitCode) {
  const { store, config, pool } = runtime;
  const server = createHttpServer({ store, turns: createTurnService(runtime), gatewayToken });
  server.listen(config.port, config.host, () => console.info("xme_agent_listening", config.port));

  const stopUsage = startUsageReporting(store, runtime.upstreams);

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
      stopUsage();
      server.close(() => void pool.end());
      setTimeout(() => server.closeAllConnections(), 90000).unref();
    });
  }
}
