import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import clientTools from "./mcp-tools.js";
import { textOf } from "./models.js";

const queryEntry = "xme.private-query";
const knowledgeEntry = "xme.knowledge-turn";
const knowledgeHistoryChars = 4096;

function conversationPair({ question, answer }, model) {
  return [{ role: "user", content: question, timestamp: 0 }, {
    role: "assistant", content: [{ type: "text", text: answer }],
    api: model.api, provider: model.provider, model: model.id,
    stopReason: "stop", timestamp: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  }];
}

function linkBranch(header, entries) {
  // 过滤消息后，重连父节点和压缩起点。
  return [header, ...entries.map(({ systemMessage, ...entry }, i) => {
    if (entry.type === "compaction") entry.firstKeptEntryId = entries[0].id;
    entry.parentId = entries[i - 1]?.id ?? null;
    return entry;
  })];
}

function knowledgeContext(recent) {
  const turns = new Map();
  // 优先保留最近的完整问答，仅允许截取最新一条回答。
  let remaining = knowledgeHistoryChars;
  for (const { id, question, answer } of recent) {
    remaining -= question.length;
    if (remaining <= 0 || (turns.size && answer.length > remaining)) break;
    const reply = answer.slice(0, remaining).toWellFormed();
    turns.set(id, { question, answer: reply });
    remaining -= reply.length;
  }
  return turns;
}

function snapshot(manager) {
  // Pi 将摘要排在上下文开头，落库时按分支顺序保存有效消息。
  const active = new Set(manager.buildContextEntries());
  const { cwd, ...header } = manager.getHeader();
  const entries = manager.getBranch().filter((entry) => active.has(entry) && entry.message?.role !== "system");
  return linkBranch(header, entries);
}

function restoreSession(cwd, [header, ...history]) {
  if (!header) return SessionManager.inMemory(cwd);
  return SessionManager.inMemory(cwd, undefined, [{ ...header, cwd }, ...history]);
}

export async function prepareHistory(entries = [], loadKnowledgeTurns) {
  // 对象指纹不进入模型消息和压缩摘要。
  const last = entries.at(-1);
  const prior = last?.customType === queryEntry ? last : undefined;
  let safeBase = prior ? entries.slice(0, -1) : entries;
  const ids = safeBase.filter(e => e.customType === knowledgeEntry).map(e => e.details.requestId);
  const turns = knowledgeContext(ids.length && loadKnowledgeTurns ? await loadKnowledgeTurns(ids) : []);
  if (turns.size < ids.length) {
    const [header, ...history] = safeBase;
    safeBase = linkBranch(header, history.filter(e => e.customType !== knowledgeEntry || turns.has(e.details.requestId)));
  }
  return { safeBase, turns, prior };
}

function guardDialogue(question, reply) {
  if (!question || !reply) return;
  return { question: question.slice(0, 256).toWellFormed(), reply: reply.slice(0, 1024).toWellFormed() };
}

export function guardPrevious({ safeBase, turns, prior }, authorizedQuery) {
  // 仅使用按当前权限校验过的查询类型，原始参数、对象指纹和工具结果均不发给守卫。
  if (prior && !prior.data.carried) {
    const topic = clientTools.find(tool => tool.name === authorizedQuery?.tool)?.label;
    return topic && { topic, type: authorizedQuery.type };
  }
  const last = safeBase.at(-1);
  if (last?.customType === knowledgeEntry) {
    const { question, answer } = turns.get(last.details.requestId);
    return guardDialogue(question, answer);
  }
  const user = safeBase.at(-2)?.message;
  if (user?.role === "user" && last.message?.role === "assistant") {
    return guardDialogue(textOf(user), textOf(last.message));
  }
}

export async function openPiSession({ modelRun, modelRuntime, history, systemPrompt, tools, prepareReasoning }) {
  const cwd = process.cwd();
  const { safeBase, prior } = history;
  const sessionManager = restoreSession(cwd, safeBase);

  const settingsManager = SettingsManager.inMemory({
    // 32K 窗口需给 Pi 默认保留的 20K 近期上下文留足空间。
    compaction: { reserveTokens: 4096 },
    retry: { enabled: false, provider: { maxRetries: 0 } },
    cacheWarming: "off",
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager, systemPrompt, appendSystemPrompt: [],
    // 使用 Pi 的请求级提示词覆盖，避免 SDK 把工作目录追加到客服指令中。
    extensionFactories: [(pi) => {
      pi.on("before_agent_start", () => ({ systemPrompt }));
      // 仅展开本次推理请求，Pi 存储和压缩均不接触问答正文、原始片段或工具引用。
      if (history.turns.size) pi.on("context", ({ messages }) => ({
        messages: messages.flatMap(message => message.customType === knowledgeEntry
          ? conversationPair(history.turns.get(message.details.requestId), modelRun.reasoningModel)
          : [message]),
      }));
    }],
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
      // 新提问开始后的摘要可能包含本轮私有数据。
      if (!promptStarted && !event.aborted && event.result) checkpoint = snapshot(sessionManager);
    }
  });
  session.agent.streamFunction = (_model, context, options) => compacting
    ? modelRun.stream(context, options, "compaction")
    : modelRun.stream(prepareReasoning(context), options, "reasoning");
  session.agent.toolExecution = "sequential";

  return {
    session, unsubscribe,
    get checkpoint() {
      if (!checkpoint || !prior) return checkpoint;
      // 本轮失败时仍可复用压缩结果，上次成功查询的元数据随之保留。
      return [...checkpoint, { ...prior, parentId: checkpoint.at(-1).id ?? null }];
    },
    snapshot({ query, usesPrivateData, knowledgeRequestId } = {}) {
      let safe = sessionManager;
      if (usesPrivateData || knowledgeRequestId) {
        safe = restoreSession(cwd, checkpoint ?? safeBase);
        if (!usesPrivateData) safe.appendCustomMessageEntry(knowledgeEntry, "", false, { requestId: knowledgeRequestId });
      }
      // 最近的私有对象可以跨轮沿用，但不能把它当成刚结束的普通问答。
      if (query) safe.appendCustomEntry(queryEntry, usesPrivateData ? query : { ...query, carried: true });
      return snapshot(safe);
    },
  };
}
