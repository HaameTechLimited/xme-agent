import { failureFields, log, withTrace } from "./logging.js";

// Usage is sent independently from model billing. An unavailable SaaS report endpoint
// leaves the source row dirty, including attempts that never received a cost receipt.
export async function reportUsage(store, upstreams) {
  const events = await store.usageEvents();
  let failure;
  for (const event of events) {
    await withTrace(null, async () => {
      try {
        await upstreams.usage(event);
        await store.usageReported(event.eventId, event.revision);
      } catch (error) {
        log.warn({ event: "usage.failed", ...failureFields(error) }, "Usage delivery delayed");
        failure = error;
      }
    }, { attempt_id: event.eventId, request_id: event.requestId });
  }
  if (failure) throw failure;
  return events.length;
}

export function startUsageReporting(store, upstreams) {
  let stopped = false;
  let timer;
  async function flush() {
    let delay = 10000;
    try {
      if (await reportUsage(store, upstreams) === 100) delay = 0;
    } catch (error) {
      log.warn({ event: "usage.retry", ...failureFields(error) }, "Usage batch will retry");
    } finally {
      if (!stopped) timer = setTimeout(flush, delay);
    }
  }
  void flush();
  return () => { stopped = true; clearTimeout(timer); };
}
