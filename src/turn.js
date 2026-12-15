import { createModelRun, textOf } from "./models.js";
import { openPiSession, previousQuery } from "./pi-session.js";
import { addKnowledge, addPreviousQuery, answerPrompt } from "./prompts.js";
import { createTurnTools } from "./tools.js";
import { errorCode, RequestError } from "./errors.js";
import { failureFields, log } from "./logging.js";

async function generate({ question, entries, modelRun, router, config, signal, onDelta, tools, knowledge, saveCheckpoint }) {
  const pi = await openPiSession({
    modelRun,
    modelRuntime: await router.sessionRuntime(),
    entries,
    tools: tools.definitions,
    systemPrompt: answerPrompt(config),
    prepareReasoning: (context) => addPreviousQuery(addKnowledge(context, knowledge), tools.previousQuery),
    restricted: () => tools.usesPrivateData || knowledge.length > 0,
  });
  const { session, unsubscribe: unsubscribeCompaction } = pi;
  const finishSessionTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (turn, turnSignal) => {
    const decision = await finishSessionTurn?.(turn, turnSignal);
    return tools.failure ? { action: "end" } : decision;
  };
  let message;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") message = event.message;
    if (!tools.usesPrivateData && event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      onDelta(event.assistantMessageEvent.delta);
    }
  });
  const abortAgent = () => { void session.abort(); };
  signal.addEventListener("abort", abortAgent, { once: true });
  try {
    signal.throwIfAborted();
    await session.prompt(question, { expandPromptTemplates: false });
    signal.throwIfAborted();
    if (tools.failure) throw tools.failure;
    if (!message || message.stopReason === "error" || message.stopReason === "aborted") {
      throw modelRun.requestFailure ?? new RequestError(503, "model_unavailable");
    }
    const text = textOf(message).trim();
    if (!text) throw new RequestError(503, "model_unavailable");
    return {
      text,
      references: tools.references,
      knowledgeRefs: knowledge.map(({ ref }) => ref),
      sessionEntries: pi.snapshot(knowledge.length && !tools.usesPrivateData ? undefined : tools.query),
    };
  } finally {
    saveCheckpoint(pi.checkpoint);
    unsubscribe();
    unsubscribeCompaction();
    signal.removeEventListener("abort", abortAgent);
    session.dispose();
  }
}

export function createTurnService({ store, upstreams, router }) {
  async function verifyStored(subject, result, signal, checks) {
    const references = result?.references ?? [];
    const start = performance.now();
    try {
      await upstreams.authorizeDelivery(subject, references, signal, checks);
      if (references.length) {
        log.info({ event: "delivery.verified", reference_count: references.length,
          duration_ms: Math.round(performance.now() - start) }, "Delivery authorized");
      }
    } catch (error) {
      log.warn({ event: "delivery.failed", reference_count: references.length, ...failureFields(error),
        duration_ms: Math.round(performance.now() - start) }, "Delivery verification failed");
      throw error;
    }
  }

  return {
    async start(subject, input, signal) {
      const previous = await store.existing(subject, input);
      if (previous) {
        await verifyStored(subject, previous.result, signal);
        return { replay: previous };
      }
      const config = await upstreams.settings(subject, signal);
      log.info({ event: "runtime.loaded", knowledge_enabled: config.tenant.knowledgeEnabled,
        guard_model: config.guardModel, reasoning_model: config.reasoningModel }, "Runtime loaded");
      log.debug({ event: "runtime.versions", platform_version: config.platform.version,
        tenant_version: config.tenant.version }, "Configuration versions");
      log.info({ event: "credit.checked", available: true }, "Credit available");
      signal.throwIfAborted();
      const turn = await store.begin(subject, input);
      if (turn.status !== "running") {
        await verifyStored(subject, turn.result, signal);
        return { replay: turn };
      }
      return { turn, config };
    },

    async run(subject, { turn, config }, signal, onDelta) {
      let emitted = "";
      let status = "completed";
      let result;
      let checkpoint;
      try {
        const question = turn.question;
        const modelRun = createModelRun({ turn, subject, periodId: config.periodId, settings: config, signal, store, upstreams, router });
        const allowed = await modelRun.guard(question);
        signal.throwIfAborted();
        if (!allowed) {
          status = "blocked";
          result = { text: "这条请求无法处理，请换个问题。" };
        } else {
          const fetchTool = (name, args, scopedSignal) => upstreams.clientTool(subject, name, args, scopedSignal);
          const [entries, knowledge] = await Promise.all([
            store.piSession(turn.conversationId),
            config.tenant.knowledgeEnabled ? upstreams.searchKnowledge(subject, question, signal) : [],
          ]);
          const tools = createTurnTools({ config, fetchTool, signal, question,
            conversationId: turn.conversationId, previous: previousQuery(entries) });
          result = await generate({
            question, modelRun, router, config, signal, entries, tools, knowledge,
            saveCheckpoint: (entries) => { checkpoint = entries; },
            onDelta(delta) {
              if (signal.aborted) return;
              emitted += delta;
              onDelta(delta);
            },
          });
          signal.throwIfAborted();
          await verifyStored(subject, result, signal);
        }
      } catch (error) {
        if (!(error instanceof RequestError) && !signal.aborted) {
          log.error({ event: "turn.failed", ...failureFields(error) }, "Unexpected turn failure");
        }
        status = emitted || signal.aborted ? "interrupted" : "failed";
        result = { text: emitted, code: signal.aborted ? "request_interrupted" : errorCode(error) };
      }
      const { sessionEntries = checkpoint, ...reply } = result;
      const configVersions = { platform: config.platform.version, tenant: config.tenant.version };
      if (!await store.finish(turn, status, { ...reply, configVersions }, sessionEntries)) {
        return { ...turn, status: "interrupted", result: { code: "request_interrupted" }, streamed: emitted.length > 0 };
      }
      const streamed = emitted.length > 0 && !reply.references?.length;
      return { ...turn, status, result: reply, streamed };
    },

    async history(subject, conversationId, signal, before) {
      const history = await store.history(subject, conversationId, before);
      // 只在本次读取内共享相同的 CRM 查询，重新打开历史时重新验证权限。
      const checks = new Map();
      for (const item of history.items) {
        try {
          await verifyStored(subject, item.result, signal, checks);
        } catch (error) {
          if (!(error instanceof RequestError) || error.status !== 403) throw error;
          item.result = { code: error.code };
        }
      }
      return history;
    },
  };
}
