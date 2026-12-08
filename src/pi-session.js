import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

export async function openPiSession({ modelRun, modelRuntime, entries, history, systemPrompt, tools, prepareReasoning }) {
  const cwd = process.cwd();
  const sessionManager = SessionManager.inMemory(cwd, undefined, entries);
  if (!entries) {
    for (const turn of history) {
      if (turn.status !== "completed" || !turn.result?.text || turn.result.references?.length
          || turn.result.knowledgeRefs?.length || turn.result.card) continue;
      sessionManager.appendMessage({ role: "user", content: turn.question, timestamp: 0 });
      sessionManager.appendMessage({
        role: "assistant", content: [{ type: "text", text: turn.result.text }],
        api: modelRun.firstModel.api, provider: modelRun.firstModel.provider, model: modelRun.firstModel.id,
        stopReason: "stop", timestamp: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
    }
  }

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
  const unsubscribe = session.subscribe(({ type }) => {
    if (type === "compaction_start") compacting = true;
    if (type === "compaction_end") compacting = false;
  });
  session.agent.streamFunction = (model, context, options) => compacting
    ? modelRun.stream(model, context, options, "compaction")
    : modelRun.stream(model, prepareReasoning(context), options, "reasoning");
  session.agent.toolExecution = "sequential";

  return { session, sessionManager, unsubscribe };
}
