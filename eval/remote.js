import { randomUUID } from "node:crypto";
import { EventSourceParserStream } from "eventsource-parser/stream";

async function chat({ url, token, customerId }, message, conversationId) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const response = await fetch(new URL("/internal/agent/chat", url), {
    method: "POST", signal: AbortSignal.timeout(90000), redirect: "error",
    headers: { Authorization: "Bearer " + token, "X-Customer-Id": customerId, "Content-Type": "application/json",
      Accept: "text/event-stream" },
    body: JSON.stringify({ clientMessageId: randomUUID(), message, conversationId }),
  });
  if (!response.ok) throw new Error("Agent HTTP " + response.status);
  if (!response.headers.get("content-type")?.startsWith("text/event-stream")) throw new Error("Expected Agent SSE");
  const stream = response.body.pipeThrough(new TextDecoderStream()).pipeThrough(new EventSourceParserStream());
  let text = "";
  let firstTextMs = null;
  for await (const { event, data } of stream) {
    const value = JSON.parse(data);
    if (event === "delta") {
      text += value.text;
      if (value.text.trim()) firstTextMs ??= elapsed();
      continue;
    }
    if (!["done", "blocked", "interrupted", "error"].includes(event)) continue;
    const status = event === "done" ? "completed" : event === "error" ? "failed" : event;
    if (status !== "failed" && (value.status !== status || !value.requestId || !value.conversationId ||
      (conversationId && value.conversationId !== conversationId))) throw new Error("Invalid Agent terminal event");
    return { question: message, text: value.message ?? text, status, requestId: value.requestId,
      conversationId: value.conversationId, code: value.code, firstTextMs, durationMs: elapsed() };
  }
  throw new Error("Agent SSE ended without a terminal event");
}

export default class RemoteProvider {
  id() { return "xme:remote:dev"; }

  async callApi(prompt) {
    const { XME_EVAL_DEV_URL: url, XME_EVAL_DEV_TOKEN: token, XME_EVAL_DEV_CUSTOMER_ID: customerId } = process.env;
    if (!url || !token || !customerId) throw new Error("Missing Dev URL, token or test customer");
    const questions = prompt.split(">>>").map(line => line.trim()).filter(Boolean);
    if (!questions.length) throw new Error("Missing question");
    const turns = [];
    const metadata = { mode: "remote", environment: "dev", turns };
    for (const question of questions) {
      const turn = await chat({ url, token, customerId }, question, turns.at(-1)?.conversationId);
      turns.push(turn);
      if (["failed", "interrupted"].includes(turn.status)) {
        return { error: turn.code ?? turn.status, metadata };
      }
      if (turn.status === "completed" && !turn.text.trim()) return { error: "Empty Agent answer", metadata };
    }
    // 多轮每行一个回答，便于原生断言按轮匹配。原文和请求 ID 保留在 metadata。
    const output = turns.map(({ status, text }) =>
      "[" + status + "] " + (turns.length === 1 ? text : text.replace(/[\r\n]+/g, " "))).join("\n");
    return { output, metadata };
  }
}
