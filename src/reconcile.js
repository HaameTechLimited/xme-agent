import { createRuntime } from "./runtime.js";
import { reconcileAttempts } from "./models.js";
import { configureLogging, failureFields, log } from "./logging.js";

const closeLogging = configureLogging();
let runtime;
try {
  runtime = await createRuntime();
  log.setBindings({ tenant: runtime.config.saasTenantCode });
  await runtime.store.ready();
  await reconcileAttempts({
    ...runtime,
    reportError(attemptId, error) {
      log.error({ event: "reconcile.pending", attempt_id: attemptId, ...failureFields(error) }, "Reconciliation pending");
      process.exitCode = 1;
    },
  });
} catch (error) {
  log.error({ event: "reconcile.failed", ...failureFields(error) }, "Reconciliation failed");
  process.exitCode = 1;
} finally {
  await runtime?.pool.end();
  await closeLogging();
}
