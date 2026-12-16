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
  // 快照仅含仍生效的分支。旧的首条消息可能已被移除，压缩检查点也不保留系统提示副本。
  return [header, ...entries.map(({ systemMessage, ...entry }, i) => {
    if (entry.type === "compaction") entry.firstKeptEntryId = entries[0].id;
    entry.parentId = entries[i - 1]?.id ?? null;
    return entry;
  })];
}

function legacyQuestion({ message }) {
  return message?.role === "user" && message.timestamp === 0 && message.content === "上一轮是一次受限查询。";
}

// 旧版没有请求 ID，按同会话已完成的提问倒序对齐。首次写回后只按 ID 读取。
function upgradePlaceholders(history, recent) {
  const questions = history.filter(e => e.message?.role === "user" || e.customType === knowledgeEntry)
    .reverse().slice(0, recent.length);
  return history.flatMap((entry, i) => {
    if (i && legacyQuestion(history[i - 1]) && entry.message?.role === "assistant" && entry.message.timestamp === 0) return [];
    if (!legacyQuestion(entry)) return [entry];
    const requestId = recent[questions.indexOf(entry)]?.id;
    if (!requestId) return [];
    return [{ type: "custom_message", id: entry.id, timestamp: entry.timestamp,
      customType: knowledgeEntry, details: { requestId }, content: "", display: false }];
  });
}

async function knowledgeHistory(entries, loadKnowledgeTurns) {
  const turns = new Map();
  const legacy = entries?.some(legacyQuestion);
  const ids = new Set(entries?.filter(e => e.customType === knowledgeEntry).map(e => e.details.requestId));
  if (!legacy && !ids.size) return { entries, turns };
  const recent = loadKnowledgeTurns ? await loadKnowledgeTurns(legacy ? [] : [...ids]) : [];
  const [header, ...branch] = entries;
  const history = legacy ? upgradePlaceholders(branch, recent) : branch;
  if (legacy) {
    for (const e of history) if (e.customType === knowledgeEntry) ids.add(e.details.requestId);
  }
  // Pi 估算上下文时看不到临时展开的正文。优先保留近期完整问答，仅当最新一条超长时截取开头。
  let remaining = knowledgeHistoryChars;
  for (const { id, question, answer } of recent) {
    if (!ids.has(id) || !answer) continue;
    remaining -= question.length;
    if (remaining <= 0 || (turns.size && answer.length > remaining)) break;
    turns.set(id, { question, answer: answer.slice(0, remaining).toWellFormed() });
    remaining -= answer.length;
  }
  const restored = history.filter(e => e.customType !== knowledgeEntry || turns.has(e.details.requestId));
  return { entries: linkBranch(header, restored), turns };
}

function snapshot(manager) {
  // Pi 会将摘要排到有效上下文的开头。持久化时保留原分支顺序，重连被压缩的父节点。
  const active = new Set(manager.buildContextEntries());
  // 系统提示和工具声明每轮按当前权限重建，旧的系统消息及其补丁不参与续聊。
  const { cwd, ...header } = manager.getHeader();
  const entries = manager.getBranch().filter((entry) => active.has(entry) && entry.message?.role !== "system");
  return linkBranch(header, entries);
}

function restoreSession(cwd, entries) {
  if (!entries?.length) return SessionManager.inMemory(cwd);
  const [header, ...history] = entries;
  return SessionManager.inMemory(cwd, undefined, [{ ...header, cwd }, ...history]);
}

export async function prepareHistory(entries, loadKnowledgeTurns) {
  // 元数据只留最新一份，进入 Pi 前取下，防止对象指纹进入模型消息和压缩摘要。
  const last = entries?.at(-1);
  const prior = last?.type === "custom" && last.customType === queryEntry ? last : undefined;
  const { entries: branch, turns } = await knowledgeHistory(prior ? entries.slice(0, -1) : entries, loadKnowledgeTurns);
  const sessionManager = restoreSession(process.cwd(), branch);
  return { sessionManager, safeBase: snapshot(sessionManager), turns, prior };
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
  if (last.customType === knowledgeEntry) {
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
  const { sessionManager, safeBase, prior } = history;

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
