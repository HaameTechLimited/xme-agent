import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { RequestError, errorCode } from "./errors.js";
import { bindTurn, failureFields, log, measurePhase, traceId, traceSummary, withTrace } from "./logging.js";

const namespace = "/internal/agent";
const progressPhases = new Set(["searching_knowledge", "querying_accounts", "querying_records", "verifying"]);
const requestTimeoutMs = 85_000;
// 预留扣费、CRM 开关和首批工具复核各 4 秒，另留 1 秒完成落库。
const deliveryReserveMs = 13_000;
const idPattern = /^[A-Za-z0-9._:-]{1,64}$/;
const uuidPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

function authenticate(request, token) {
  const actual = Buffer.from(request.headers.authorization ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new RequestError(401, "unauthorized");
  }
  const customerId = request.headers["x-customer-id"];
  if (!idPattern.test(customerId ?? "")) {
    throw new RequestError(400, "invalid_identity");
  }
  return { customerId };
}

async function readChat(request) {
  if (request.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
    throw new RequestError(415, "unsupported_media_type");
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 16384) throw new RequestError(413, "message_too_large");
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks));
  } catch {
    throw new RequestError(400, "invalid_message");
  }
  if (!body || typeof body.message !== "string" || !body.message.trim() || body.message.length > 2000
      || typeof body.clientMessageId !== "string" || !uuidPattern.test(body.clientMessageId)
      || (body.conversationId != null && (typeof body.conversationId !== "string" || !uuidPattern.test(body.conversationId)))) {
    throw new RequestError(400, "invalid_message");
  }
  return { message: body.message.trim(), clientMessageId: body.clientMessageId.toLowerCase(),
    conversationId: body.conversationId?.toLowerCase() };
}

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

function send(response, event, data) {
  if (!response.destroyed) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sendTurn(response, turn, onDelta) {
  const { text = "", code } = turn.result ?? {};
  const remaining = text.slice(turn.streamedLength ?? 0);
  if (remaining && turn.status !== "blocked") onDelta(remaining);
  const event = turn.status === "completed" ? "done" : turn.status === "failed" ? "error" : turn.status;
  send(response, event, { requestId: turn.id, conversationId: turn.conversationId, status: turn.status,
    ...(turn.status === "blocked" ? { message: text } : {}), ...(code ? { code } : {}) });
}

function conversationCursor(value) {
  if (value === null) return null;
  const [stamp, id, extra] = value.split(".");
  if (!/^\d{1,13}$/.test(stamp) || !uuidPattern.test(id) || extra !== undefined) {
    throw new RequestError(400, "invalid_cursor");
  }
  return { time: new Date(Number(stamp)), id: id.toLowerCase() };
}

function historyMessages(turns) {
  return turns.flatMap(({ id, status, question, result }) => [
    { requestId: id, role: "user", status, text: question },
    ...(result ? [{ requestId: id, role: "assistant", status, text: result.text ?? "",
      ...(result.code ? { code: result.code } : {}) }] : []),
  ]);
}

export function createHttpServer({ store, turns, gatewayToken }) {
  return createServer((request, response) =>
    withTrace(request.headers["x-trace-id"], () => handle(request, response)));

  async function handle(request, response) {
    const start = performance.now();
    const textTiming = {};
    const { pathname: path, searchParams } = new URL(request.url, "http://localhost");
    const chat = request.method === "POST" && path === namespace + "/chat";
    response.setHeader("X-Trace-Id", traceId());
    const disconnect = new AbortController();
    response.on("close", () => disconnect.abort());
    const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(requestTimeoutMs)]);
    try {
      if (request.method === "GET" && path === "/healthz") {
        json(response, 200, { status: "ok" });
        return;
      }
      if (request.method === "GET" && path === "/readyz") {
        await store.ready();
        json(response, 200, { status: "ready" });
        return;
      }
      const subject = authenticate(request, gatewayToken);
      if (chat) {
        const input = await readChat(request);
        log.info({ event: "chat.received", client_message_id: input.clientMessageId,
          conversation_id: input.conversationId }, "Chat received");
        const started = await measurePhase("startup_ms", () => turns.start(subject, input, signal));
        bindTurn(started.replay ?? started.turn);
        response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
        response.write(": connected\n\n");
        const heartbeat = setInterval(() => {
          if (!response.destroyed) response.write(": heartbeat\n\n");
        }, 10000);
        try {
          const onStatus = (phase) => {
            if (request.headers["x-agent-progress"] === "1" && progressPhases.has(phase)) send(response, "status", { phase });
          };
          const onDelta = text => {
            if (response.destroyed) return;
            send(response, "delta", { text });
            if (!text.trim()) return;
            textTiming.last_text_ms = Math.round(performance.now() - start);
            textTiming.first_text_ms ??= textTiming.last_text_ms;
          };
          const turn = started.replay ?? await turns.run(subject, started, signal, onDelta,
            start + requestTimeoutMs - deliveryReserveMs, onStatus);
          sendTurn(response, turn, onDelta);
          response.end();
          const fields = { ...traceSummary(), ...textTiming, status: turn.status, replay: Boolean(started.replay),
            duration_ms: Math.round(performance.now() - start), error_code: turn.result?.code };
          if (turn.status === "interrupted" || disconnect.signal.aborted) {
            log.warn({ ...fields, event: "chat.interrupted" }, "Chat interrupted");
          } else if (turn.status === "failed") {
            log.error({ ...fields, event: "chat.failed" }, "Chat failed");
          } else {
            log.info({ ...fields, event: "chat.completed" }, "Chat completed");
          }
        } finally {
          clearInterval(heartbeat);
        }
        return;
      }
      if (request.method === "GET" && path === namespace + "/conversations") {
        json(response, 200, await store.list(subject, conversationCursor(searchParams.get("before"))));
        return;
      }
      const match = path.match(/^\/internal\/agent\/conversations\/([^/]+)\/messages$/);
      if (request.method === "GET" && match && uuidPattern.test(match[1])) {
        const before = searchParams.get("before");
        if (before !== null && !uuidPattern.test(before)) throw new RequestError(400, "invalid_cursor");
        const page = await turns.history(subject, match[1].toLowerCase(), signal, before?.toLowerCase());
        json(response, 200, { ...page, items: historyMessages(page.items) });
        return;
      }
      throw new RequestError(404, "not_found");
    } catch (error) {
      const code = errorCode(error);
      const status = error instanceof RequestError ? error.status : 503;
      const fields = { event: chat ? "chat.failed" : "request.failed", ...(chat ? traceSummary() : {}), ...textTiming, ...failureFields(error),
        duration_ms: Math.round(performance.now() - start), http_status: status };
      if (chat && signal.aborted) {
        log.warn({ ...fields, event: "chat.interrupted" }, "Chat interrupted");
      } else if (status < 500) {
        log.warn(fields, "Request rejected");
      } else {
        log.error(fields, "Request failed");
      }
      if (response.destroyed) return;
      if (response.headersSent) {
        send(response, "error", { code });
        response.end();
      } else {
        json(response, status, { code });
      }
    }
  }
}
