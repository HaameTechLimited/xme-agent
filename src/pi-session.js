import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const maxSnapshotBytes = 512 * 1024;

function appendTextTurn(manager, question, answer, model) {
  manager.appendMessage({ role: "user", content: question, timestamp: 0 });
  manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: answer }],
    api: model.api, provider: model.provider, model: model.id,
    stopReason: "stop", timestamp: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
}

function snapshot(manager) {
  const header = manager.getHeader();
  const branch = manager.getBranch();
  const compaction = branch.findLast(({ type }) => type === "compaction");
  const firstKept = compaction ? branch.findIndex(({ id }) => id === compaction.firstKeptEntryId) : 0;
  const active = branch.slice(firstKept < 0 ? branch.indexOf(compaction) : firstKept);
  const byteLength = (entry) => Buffer.byteLength(JSON.stringify(entry)) + 1;
  let remaining = maxSnapshotBytes - 2 - byteLength(header);

  // Pi discards summarized history in the projection but keeps the original entries in its tree.
  // Reserve space for the latest summary, then keep recent complete turns if the tail exceeds the byte budget.
  const keepSummary = compaction && byteLength(compaction) <= remaining;
  if (keepSummary) remaining -= byteLength(compaction);
  let first = 0;
  let recentTurn = active.length;
  for (let index = active.length - 1; index >= 0; index--) {
    const entry = active[index];
    if (entry === compaction) continue;
    remaining -= byteLength(entry);
    if (remaining < 0) {
      first = recentTurn;
      break;
    }
    if (entry.type === "message" && entry.message.role === "user") recentTurn = index;
  }
  const retained = active.slice(first);
  if (compaction) {
    const summaryIndex = retained.indexOf(compaction);
    if (summaryIndex === -1 && keepSummary) {
      retained.unshift({ ...compaction, firstKeptEntryId: compaction.id });
    } else if (summaryIndex !== -1) {
      if (!keepSummary) retained.splice(summaryIndex, 1);
      else if (first > 0) retained[summaryIndex] = { ...compaction, firstKeptEntryId: retained[0].id };
    }
  }
  return [header, ...retained.map((entry, index) => ({ ...entry, parentId: retained[index - 1]?.id ?? null }))];
}

export async function openPiSession({ modelRun, modelRuntime, entries, history, systemPrompt, tools, prepareReasoning, restricted }) {
  const cwd = process.cwd();
  const sessionManager = SessionManager.inMemory(cwd, undefined, entries);
  if (!entries) {
    for (const turn of history) {
      if (turn.status !== "completed" || !turn.result?.text || turn.result.references?.length
          || turn.result.knowledgeRefs?.length || turn.result.card) continue;
      appendTextTurn(sessionManager, turn.question, turn.result.text, modelRun.firstModel);
    }
  }
  const safeBase = restricted ? snapshot(sessionManager) : undefined;

  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: true, reserveTokens: 4096, keepRecentTokens: 8192 },
    retry: { enabled: false, provider: { maxRetries: 0 } },
    cacheWarming: "off",
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, systemPrompt, appendSystemPrompt: [],
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd, agentDir: cwd, modelRuntime, sessionManager, settingsManager, resourceLoader,
    model: modelRun.firstModel, thinkingLevel: "off",
    tools: tools.map(({ name }) => name), customTools: tools,
  });

  let compacting = false;
  let promptStarted = false;
  let checkpoint;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_start" && event.message.role === "user") promptStarted = true;
    if (event.type === "compaction_start") compacting = true;
    if (event.type === "compaction_end") {
      compacting = false;
      // A summary created after the new question starts may repeat restricted content.
      if (!promptStarted && !event.aborted && event.result) checkpoint = snapshot(sessionManager);
    }
  });
  session.agent.streamFunction = (model, context, options) => compacting
    ? modelRun.stream(model, context, options, "compaction")
    : modelRun.stream(model, prepareReasoning(context), options, "reasoning");
  session.agent.toolExecution = "sequential";

  return {
    session, unsubscribe,
    get checkpoint() { return checkpoint; },
    snapshot() {
      if (!restricted) return snapshot(sessionManager);
      const safe = SessionManager.inMemory(cwd, undefined, [...(checkpoint ?? safeBase)]);
      appendTextTurn(safe, "上一轮是一次受限查询。", "上一轮的详细内容未保留，需要时请重新查询。", modelRun.firstModel);
      return snapshot(safe);
    },
  };
}
