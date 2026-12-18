import { createHttpServer } from "./http.js";
import { once } from "node:events";
import { createRuntime } from "./runtime.js";
import { loadEnvironment } from "./config/index.js";
import { startUsageReporting } from "./usage.js";
import { drainSettlements } from "./models.js";
import { createTurnService } from "./turn.js";
import { configureLogging, failureFields, log } from "./logging.js";

const environment = loadEnvironment();
const closeLogging = configureLogging(environment);
let runtime;
let server;
try {
  runtime = await createRuntime(environment);
  log.setBindings({ tenant: runtime.config.saasTenantCode });
  await runtime.store.ready();
  const { store, config } = runtime;
  server = createHttpServer({ store, turns: createTurnService(runtime), gatewayToken: config.crmToken });
  server.listen(config.port, config.host);
  await once(server, "listening");
  log.info({ event: "agent.started", port: server.address().port }, "Agent listening");
} catch (error) {
  await runtime?.pool.end();
  log.error({ event: "agent.start_failed", ...failureFields(error) }, "Agent startup failed");
  await closeLogging();
  process.exitCode = 1;
}

if (!process.exitCode) {
  const stopUsage = startUsageReporting(runtime.store, runtime.upstreams);

  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
      stopUsage();
      server.close(async () => {
        await drainSettlements();
        await runtime.pool.end();
        await closeLogging();
      });
      setTimeout(() => server.closeAllConnections(), 90000).unref();
    });
  }
}
