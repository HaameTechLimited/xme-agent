import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

function appendRestrictedTurn(manager, model) {
  manager.appendMessage({ role: "user", content: "上一轮是一次受限查询。", timestamp: 0 });
  manager.appendMessage({
    role: "assistant", content: [{ type: "text", text: "上一轮的详细内容未保留，需要时请重新查询。" }],
    api: model.api, provider: model.provider, model: model.id,
    stopReason: "stop", timestamp: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
}

function snapshot(manager) {
  // Pi 会将摘要排到有效上下文的开头。持久化时保留原分支顺序，重连被压缩的父节点。
  const active = new Set(manager.buildContextEntries());
  const entries = manager.getBranch().filter((entry) => active.has(entry));
  return [manager.getHeader(), ...entries.map((entry, i) => ({ ...entry, parentId: entries[i - 1]?.id ?? null }))];
}

export async function openPiSession({ modelRun, modelRuntime, entries, systemPrompt, tools, prepareReasoning, restricted }) {
  const cwd = process.cwd();
  const sessionManager = SessionManager.inMemory(cwd, undefined, entries);
  const safeBase = snapshot(sessionManager);

  const settingsManager = SettingsManager.inMemory({
    // 32K 窗口需给 Pi 默认保留的 20K 近期上下文留足空间。
    compaction: { reserveTokens: 4096 },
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
    model: modelRun.reasoningModel, thinkingLevel: "off",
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
  session.agent.streamFunction = (_model, context, options) => compacting
    ? modelRun.stream(context, options, "compaction")
    : modelRun.stream(prepareReasoning(context), options, "reasoning");
  session.agent.toolExecution = "sequential";

  return {
    session, unsubscribe,
    get checkpoint() { return checkpoint; },
    snapshot() {
      if (!restricted()) return snapshot(sessionManager);
      const safe = SessionManager.inMemory(cwd, undefined, [...(checkpoint ?? safeBase)]);
      appendRestrictedTurn(safe, modelRun.reasoningModel);
      return snapshot(safe);
    },
  };
}
