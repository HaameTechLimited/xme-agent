import { createModelRun, textOf } from "./models.js";
import { openPiSession } from "./pi-session.js";
import { addKnowledge, answerPrompt, guardPrompt } from "./prompts.js";
import { createTurnTools } from "./tools.js";
import { errorCode, RequestError } from "./errors.js";

async function generate({ question, history, entries, modelRun, router, config, signal, onDelta, tools, knowledge, saveCheckpoint }) {
  const pi = await openPiSession({
    modelRun,
    modelRuntime: await router.sessionRuntime(),
    entries,
    history,
    tools: tools.definitions,
    systemPrompt: answerPrompt(config),
    prepareReasoning: (context) => addKnowledge(context, knowledge),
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
      sessionEntries: pi.snapshot(),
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
  function verifyStored(subject, result, signal) {
    return upstreams.authorizeDelivery(subject, result?.references ?? [], signal);
  }

  return {
    async start(subject, input, signal) {
      const previous = await store.existing(subject, input);
      if (previous) {
        await verifyStored(subject, previous.result, signal);
        return { replay: previous };
      }
      const config = await upstreams.settings(subject, signal);
      await upstreams.credit(signal);
      signal.throwIfAborted();
      const turn = await store.begin(subject, input, config.limits);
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
        const history = (await store.history(subject, turn.conversationId)).filter(({ id }) => id !== turn.id);
        const previous = history.findLast((old) => old.status === "completed" && old.result?.selected)?.result.selected;
        const question = turn.question;
        const modelRun = createModelRun({ turn, settings: config, signal, store, upstreams, router });
        const reference = previous ? { suffix: previous.suffix, currency: previous.currency } : null;
        const allowed = await modelRun.guard(question, reference, guardPrompt(config));
        signal.throwIfAborted();
        if (!allowed) {
          status = "blocked";
          result = { text: "这条请求无法处理，请换个问题。" };
        } else {
          const fetchTool = (name, args, scopedSignal) => upstreams.clientTool(subject, name, args, scopedSignal);
          const tools = createTurnTools({ question, config, fetchTool, signal });
          result = await tools.directReply(previous);
          if (!result) {
            const [entries, knowledge] = await Promise.all([
              store.piSession(turn.conversationId),
              config.tenant.knowledgeEnabled ? upstreams.searchKnowledge(subject, question, signal) : [],
            ]);
            result = await generate({
              question, history, modelRun, router, config, signal, entries, tools, knowledge,
              saveCheckpoint: (entries) => { checkpoint = entries; },
              onDelta(delta) {
                if (signal.aborted) return;
                emitted += delta;
                onDelta(delta);
              },
            });
          }
          signal.throwIfAborted();
          await verifyStored(subject, result, signal);
        }
      } catch (error) {
        status = emitted || signal.aborted ? "interrupted" : "failed";
        result = { text: emitted, code: signal.aborted ? "request_interrupted" : errorCode(error) };
      }
      const { sessionEntries = checkpoint, ...reply } = result;
      const configVersions = { platform: config.platform.version, tenant: config.tenant.version };
      if (!await store.finish(turn, status, { ...reply, configVersions }, sessionEntries)) {
        return { ...turn, status: "interrupted", result: { code: "request_interrupted" }, streamed: emitted.length > 0 };
      }
      const streamed = emitted.length > 0 && !reply.references?.some(({ tool }) => tool);
      return { ...turn, status, result: reply, streamed };
    },

    async history(subject, conversationId, signal) {
      const history = await store.history(subject, conversationId);
      for (const item of history) {
        try {
          await verifyStored(subject, item.result, signal);
        } catch (error) {
          if (!(error instanceof RequestError) || error.status !== 403) throw error;
          item.result = { code: error.code };
        }
      }
      return history;
    },
  };
}
