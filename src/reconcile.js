import { createRuntime } from "./runtime.js";
import { reconcileAttempts } from "./models.js";

const runtime = await createRuntime();
try {
  await runtime.store.ready();
  await reconcileAttempts({
    ...runtime,
    reportError(attemptId) {
      console.error("xme_agent_reconcile_pending", attemptId);
      process.exitCode = 1;
    },
  });
} finally {
  await runtime.pool.end();
}
