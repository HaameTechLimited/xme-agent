// Usage is sent independently from model billing. An unavailable SaaS report endpoint
// leaves the source row dirty, including attempts that never received a cost receipt.
export async function reportUsage(store, upstreams) {
  const events = await store.usageEvents();
  let failure;
  for (const { revision, ...event } of events) {
    try {
      await upstreams.usage(event);
      await store.usageReported(event.eventId, revision);
    } catch (error) {
      failure = error;
    }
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
    } catch {
      console.warn("xme_agent_usage_delivery_delayed");
    } finally {
      if (!stopped) timer = setTimeout(flush, delay);
    }
  }
  void flush();
  return () => { stopped = true; clearTimeout(timer); };
}
