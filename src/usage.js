import { failureFields, log, withTrace } from "./logging.js";

// Usage is sent independently from model billing. An unavailable SaaS report endpoint
// leaves the source row dirty, including attempts that never received a cost receipt.
export async function reportUsage(store, upstreams, includePending = true) {
  const events = await store.usageEvents(includePending);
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
  let running = false;
  let queued = false;
  let sweepDue = false;
  let timer;
  function wake() {
    if (running) queued = true;
    else if (!timer) timer = setTimeout(() => flush(false), 200);
  }

  async function flush(includePending = true) {
    if (running) {
      sweepDue = true;
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    running = true;
    // 回执触发时只发已结束的调用。启动和补扫还会捞取未收到回执的流水。
    try {
      do {
        includePending ||= sweepDue;
        sweepDue = false;
        queued = false;
        const count = await reportUsage(store, upstreams, includePending);
        if (count < 100 && !queued && !sweepDue) break;
      } while (!stopped);
    } catch (error) {
      log.warn({ event: "usage.retry", ...failureFields(error) }, "Usage batch will retry");
      if (!stopped) timer = setTimeout(flush, 10_000);
    } finally {
      running = false;
    }
  }
  store.on("usage", wake);
  const sweep = setInterval(flush, 300_000);
  void flush();
  return () => {
    stopped = true;
    store.off("usage", wake);
    clearInterval(sweep);
    clearTimeout(timer);
  };
}
