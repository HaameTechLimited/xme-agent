import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { RequestError, errorCode } from "./errors.js";

const namespace = "/internal/agent";
const idPattern = /^[A-Za-z0-9._:-]{1,64}$/;
const uuidPattern = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

function authenticate(request, token) {
  const actual = Buffer.from(request.headers.authorization ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new RequestError(401, "unauthorized");
  }
  const tenantId = request.headers["x-tenant-id"];
  const customerId = request.headers["x-customer-id"];
  if (!idPattern.test(tenantId ?? "") || !idPattern.test(customerId ?? "")) {
    throw new RequestError(400, "invalid_identity");
  }
  return { tenantId, customerId };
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

function sendTurn(response, turn) {
  const { text, card, code } = turn.result ?? {};
  if (text && turn.status !== "blocked" && !turn.streamed) send(response, "delta", { text });
  if (card) send(response, "card", card);
  const event = turn.status === "completed" ? "done" : turn.status === "failed" ? "error" : turn.status;
  send(response, event, { requestId: turn.id, conversationId: turn.conversationId, status: turn.status,
    ...(turn.status === "blocked" ? { message: text } : {}), ...(code ? { code } : {}) });
}

function historyMessages(turns) {
  return turns.flatMap(({ id, status, question, result }) => [
    { requestId: id, role: "user", status, text: question, card: null },
    ...(result ? [{ requestId: id, role: "assistant", status, text: result.text ?? "", card: result.card ?? null,
      ...(result.code ? { code: result.code } : {}) }] : []),
  ]);
}

export function createHttpServer({ store, turns, gatewayToken }) {
  return createServer(async (request, response) => {
    const path = new URL(request.url, "http://localhost").pathname;
    const disconnect = new AbortController();
    response.on("close", () => disconnect.abort());
    const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(85000)]);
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
      if (request.method === "POST" && path === namespace + "/chat") {
        const input = await readChat(request);
        const started = await turns.start(subject, input, signal);
        response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
        response.write(": connected\n\n");
        const heartbeat = setInterval(() => {
          if (!response.destroyed) response.write(": heartbeat\n\n");
        }, 10000);
        try {
          const turn = started.replay ?? await turns.run(subject, started, signal, (delta) => {
            send(response, "delta", { text: delta });
          });
          sendTurn(response, turn);
          response.end();
        } finally {
          clearInterval(heartbeat);
        }
        return;
      }
      if (request.method === "GET" && path === namespace + "/conversations") {
        json(response, 200, await store.list(subject));
        return;
      }
      const match = path.match(/^\/internal\/agent\/conversations\/([^/]+)\/messages$/);
      if (request.method === "GET" && match && uuidPattern.test(match[1])) {
        json(response, 200, historyMessages(await turns.history(subject, match[1].toLowerCase(), signal)));
        return;
      }
      throw new RequestError(404, "not_found");
    } catch (error) {
      const code = errorCode(error);
      if (!(error instanceof RequestError)) console.error("xme_agent_request_failed", error.code ?? error.name);
      if (response.destroyed) return;
      if (response.headersSent) {
        send(response, "error", { code });
        response.end();
      } else {
        json(response, error instanceof RequestError ? error.status : 503, { code });
      }
    }
  });
}
