import { createModelRun, textOf } from "./models.js";
import { guardPrevious, openPiSession, prepareHistory } from "./pi-session.js";
import { addTurnContext, answerPrompt, turnTime } from "./prompts.js";
import { createTurnTools, isInbox, isKnownTool, preflightQuery } from "./tools.js";
import { errorCode, RequestError } from "./errors.js";
import { failureFields, log, logToolExecution, measurePhase } from "./logging.js";

async function generate({ turn, history, modelRun, router, config, signal, onDelta, onToolCall, onStatus, tools, saveCheckpoint }) {
  const time = turnTime(config.crmTime);
  const pi = await measurePhase("pi_session_init_ms", async () => openPiSession({
    modelRun,
    modelRuntime: await router.sessionRuntime(),
    history,
    tools: tools.definitions,
    systemPrompt: answerPrompt(config),
    prepareReasoning: (context) => addTurnContext(tools.knowledge.prepare(context), tools.reasoningQuery, tools.knowledge.prefetched, time),
  }));
  const { session, unsubscribe: unsubscribeCompaction } = pi;
  // 保留 Pi 的收尾逻辑。工具发生不可恢复的错误后立即结束，避免模型继续推理并产生费用。
  const finishSessionTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (turn, turnSignal) => {
    const decision = await finishSessionTurn?.(turn, turnSignal);
    return tools.failure ? { action: "end" } : decision;
  };
  let message;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      logToolExecution(event, isKnownTool(event.toolName) ? event.toolName : "unknown", signal.aborted);
      if (event.type === "tool_execution_end") return;
      if (event.toolName.endsWith("_knowledge")) onStatus("searching_knowledge");
      else if (["get_wallets", "get_trading_accounts"].includes(event.toolName)) onStatus("querying_accounts");
      else onStatus("querying_records");
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      message = event.message;
      const calls = message.content.filter(({ type }) => type === "toolCall");
      if (calls.length) {
        tools.knowledge.plan(calls);
        onToolCall();
      }
    }
    if (!tools.usesPrivateData && event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      onDelta(event.assistantMessageEvent.delta);
    }
  });
  const abortAgent = () => { void session.abort(); };
  signal.addEventListener("abort", abortAgent, { once: true });
  try {
    signal.throwIfAborted();
    await session.prompt(turn.question, { expandPromptTemplates: false });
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
      knowledgeRefs: tools.knowledge.refs,
      sessionEntries: pi.snapshot({ query: tools.query, usesPrivateData: tools.usesPrivateData,
        knowledgeRequestId: tools.knowledge.used ? turn.id : undefined }),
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
      // 旧回复可能引用了原始凭据，重新授权不能使这些文本变得安全。
      if (references.some(ref => isInbox(ref.tool, ref.parameters) && ref.inboxFiltered !== true && ref.metadataOnly !== true)) {
        result.text = "为保护账户安全，该历史回复已隐藏。请前往客户前台站内信查看详情。";
      }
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
      // 读取 CRM 配置时并行查幂等记录。SaaS 余额需晚于本地扣费水位，重放不请求余额。
      const creditWatermark = () => measurePhase("credit_watermark_ms", () => store.creditWatermark());
      const lookup = Promise.all([
        measurePhase("existing_lookup_ms", () => store.existing(subject, input)),
        creditWatermark(),
      ]);
      // 仅幂等重放复用本次并行查询的权限。新生成的回复仍须在交付前重新鉴权。
      const checks = new Map();
      const load = (options) => measurePhase("settings_ms", () => upstreams.settings(subject, signal, input.message, options));
      const settings = load({ checks, needsRuntime: lookup.then(([previous]) => !previous) }).catch(error => ({ error }));
      const [previous, watermark] = await lookup;
      if (previous) {
        await verifyStored(subject, previous.result, signal, checks);
        return { replay: previous };
      }
      let config = await settings;
      if (config.error) throw config.error;
      const begin = (watermark) => {
        signal.throwIfAborted();
        return measurePhase("begin_transaction_ms", () =>
          store.begin(subject, input, { availableCredit: config.availableCredit, watermark }));
      };
      let turn;
      try {
        turn = await begin(watermark);
      } catch (error) {
        if (!error.retryCredit) throw error;
        const next = await creditWatermark();
        config = await load();
        turn = await begin(next);
      }
      log.info({ event: "runtime.loaded", knowledge_enabled: config.tenant.knowledgeEnabled,
        guard_model: config.guardModel, reasoning_model: config.reasoningModel }, "Runtime loaded");
      log.debug({ event: "runtime.versions", platform_version: config.platform.version,
        tenant_version: config.tenant.version }, "Configuration versions");
      log.info({ event: "credit.checked", available: true }, "Credit available");
      if (turn.status !== "running") {
        await verifyStored(subject, turn.result, signal);
        return { replay: turn };
      }
      const { sessionEntries, ...current } = turn;
      return { turn: current, config, sessionEntries };
    },

    async run(subject, { turn, config, sessionEntries: priorEntries }, signal, onDelta, modelDeadline, onStatus = () => {}) {
      let emitted = "";
      let preambleLength = 0;
      let status = "completed";
      let result;
      let checkpoint;
      let failure;
      const stop = new AbortController();
      const workSignal = AbortSignal.any([signal, stop.signal]);
      const modelRun = createModelRun({
        turn, subject, periodId: config.periodId, settings: config, signal: workSignal, modelDeadline, store, upstreams, router,
      });
      let phase;
      const progress = next => {
        if (phase !== next && !workSignal.aborted) onStatus(next);
        phase = next;
      };
      try {
        const question = turn.question;
        const history = await measurePhase("history_load_ms", () => prepareHistory(priorEntries, config.tenant.knowledgeEnabled
          ? (ids) => store.knowledgeTurns(subject, turn.conversationId, ids) : undefined));
        const tools = createTurnTools({
          config, signal: workSignal, question, conversationId: turn.conversationId, previous: history.prior?.data,
          fetchTool: (name, args, sig) => upstreams.clientTool(subject, name, args, sig),
          searchKnowledge: (args, sig) => upstreams.searchKnowledge(subject, args, sig),
          readKnowledge: (args, sig) => upstreams.readKnowledge(subject, args, sig),
        });
        const { decision } = await modelRun.startGuard(question, guardPrevious(history, tools.previousQuery));
        // 只报告守卫放行时仍在等待的预取，避免补发已结束的阶段。
        let preparing;
        const prefetch = async (phase, request) => {
          preparing = phase;
          try {
            return await request;
          } finally {
            preparing = undefined;
          }
        };
        const produce = async () => {
          if (config.tenant.knowledgeEnabled) {
            const ref = config.tenant.matchedQaRef;
            const query = !ref && preflightQuery(question);
            if (ref) {
              await prefetch("searching_knowledge", tools.knowledge.loadQa(ref, question, workSignal));
            } else if (query) {
              const page = await prefetch("searching_knowledge", upstreams.preflightKnowledge(subject, query, workSignal));
              if (page) tools.knowledge.usePassage(page);
            }
            log.debug({ event: "knowledge.route", route: ref ? "qa" : query ? "preflight" : "skipped" }, "Knowledge route selected");
            log.info({ event: "knowledge.qa_checked", matched: !!ref, loaded: !!ref && !!tools.knowledge.prefetched },
              "Exact QA lookup completed");
          }
          if (tools.shouldPrefetch) {
            await prefetch("querying_accounts", tools.prefetchSelection());
            // 预取只在服务内进行，私有引用须等放行后才能发给模型。
            if (!await decision) return;
          }
          workSignal.throwIfAborted();
          return generate({
            turn, modelRun, router, config, signal: workSignal, history, tools, onStatus: progress,
            saveCheckpoint: entries => { checkpoint = entries; },
            onToolCall() { preambleLength = emitted.length; },
            onDelta(delta) {
              if (workSignal.aborted) return;
              emitted += delta;
              onDelta(delta);
            },
          });
        };
        // 拒绝或守卫故障时取消在途请求，等回执写完再结算。
        const [guard, answer] = await Promise.allSettled([
          decision.then(allowed => {
            if (!allowed) stop.abort();
            else if (preparing) progress(preparing);
            return allowed;
          }, error => { stop.abort(); throw error; }),
          produce(),
        ]);
        signal.throwIfAborted();
        if (guard.status === "rejected") throw guard.reason;
        if (!guard.value) {
          status = "blocked";
          result = { text: "这条请求无法处理，请换个问题。" };
        } else {
          if (answer.status === "rejected") throw answer.reason;
          result = answer.value;
        }
      } catch (error) {
        failure = error;
      }
      if (stop.signal.aborted) checkpoint = undefined;

      // 私有答复通过复核后才交付，已落库的模型费用在后台结算。
      const deliver = async () => {
        if (failure || status !== "completed") return;
        if (result.references.length) progress("verifying");
        await verifyStored(subject, result, signal);
        signal.throwIfAborted();
        if (emitted.length === preambleLength) {
          emitted += result.text;
          onDelta(result.text);
        }
        result.text = emitted;
      };
      modelRun.settleAsync();
      try {
        await deliver();
      } catch (error) {
        failure = error;
      }
      if (failure) {
        if (!(failure instanceof RequestError) && !signal.aborted) {
          log.error({ event: "turn.failed", ...failureFields(failure) }, "Unexpected turn failure");
        }
        status = emitted.length > preambleLength || signal.aborted ? "interrupted" : "failed";
        const references = emitted.length > preambleLength ? result?.references : undefined;
        result = { text: emitted, references, code: signal.aborted ? "request_interrupted" : errorCode(failure) };
      }
      const { sessionEntries = checkpoint, ...reply } = result;
      const configVersions = { platform: config.platform.version, tenant: config.tenant.version };
      const finished = await measurePhase("finish_ms", () => store.finish(turn, status, { ...reply, configVersions }, sessionEntries));
      if (!finished) {
        return { ...turn, status: "interrupted", result: { code: "request_interrupted" } };
      }
      return { ...turn, status, result: reply, streamedLength: emitted.length };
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
