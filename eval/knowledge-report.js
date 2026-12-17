function latency(values) {
  const samples = values.filter(Number.isFinite).sort((a, b) => a - b);
  const percentile = p => samples.length ? Math.round(samples[Math.ceil(p * samples.length) - 1]) : null;
  return { n: samples.length, p50: percentile(0.5), p95: percentile(0.95) };
}

function percent(hits, total) {
  return total ? +(100 * hits / total).toFixed(2) : null;
}

function summarize(rows, chat) {
  const stats = { cases: rows.length, passed: rows.filter(r => r.success).length };
  if (chat) {
    const turns = rows.flatMap(row => row.response?.metadata?.turns ?? []);
    const completed = turns.filter(turn => turn.status === "completed");
    return { ...stats, turns: turns.length, completed: completed.length,
      blocked: turns.filter(t => t.status === "blocked").length,
      firstTextMs: latency(completed.map(t => t.firstTextMs)), durationMs: latency(completed.map(t => t.durationMs)) };
  }
  const valid = rows.filter(r => r.response?.metadata?.codes);
  const positive = valid.filter(r => r.vars.expected);
  const negative = valid.filter(r => !r.vars.expected);
  return { ...stats, errors: rows.length - valid.length, positive: positive.length, negative: negative.length,
    top1Pct: percent(positive.filter(r => r.response.metadata.codes[0] === r.vars.expected).length, positive.length),
    hitAt5Pct: percent(positive.filter(r => r.response.metadata.codes.includes(r.vars.expected)).length, positive.length),
    falseRecallPct: percent(negative.filter(r => r.response.metadata.codes.length > 0).length, negative.length),
    searchMs: latency(valid.map(r => r.response.metadata.durationMs)) };
}

export function report(rows, chat, groupBy = "language") {
  return { all: summarize(rows, chat), ...Object.fromEntries(
    Object.entries(Object.groupBy(rows, row => row.vars[groupBy])).map(([key, group]) => [key, summarize(group, chat)])) };
}
