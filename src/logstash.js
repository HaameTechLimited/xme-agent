import { createConnection } from "node:net";

// One JSON line per event. A slow collector must never hold up an SSE response.
export function createLogstash(destination, warn, { capacity = 1024, retryMs = 5000 } = {}) {
  const match = /^([\w.-]+|\[[\da-fA-F:]+\]):(\d{1,5})$/.exec(destination);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) {
    warn({ event: "logstash.invalid_destination" }, "Invalid Logstash address, using stdout");
    return;
  }
  const host = match[1].replace(/^\[|\]$/g, "");
  const port = Number(match[2]);
  const queue = [];
  let socket;
  let retry;
  let closing = false;
  let dropped = 0;
  let offline = false;

  function drain() {
    if (!socket?.writable || socket.connecting) return;
    while (queue.length && !socket.writableNeedDrain) {
      if (!socket.write(queue.shift())) socket.setTimeout(10000);
    }
    if (closing && !queue.length) socket.end();
  }

  function connect() {
    socket = createConnection({ host, port });
    socket.setKeepAlive(true, 30000);
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("connect", () => {
      socket.setTimeout(0);
      offline = false;
      drain();
    });
    socket.on("drain", () => {
      socket.setTimeout(0);
      drain();
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      socket = undefined;
      if (closing) return;
      if (!offline) warn({ event: "logstash.disconnected" }, "Logstash disconnected, retrying");
      offline = true;
      retry = setTimeout(connect, retryMs);
      retry.unref();
    });
  }

  connect();
  return {
    write(line) {
      if (closing) return;
      if (queue.length >= capacity) {
        dropped++;
        if (dropped === 1 || dropped % 100 === 0) {
          warn({ event: "logstash.dropped", dropped }, "Logstash queue full");
        }
        return;
      }
      queue.push(line);
      drain();
    },
    async close() {
      closing = true;
      clearTimeout(retry);
      if (!socket) return;
      await new Promise((resolve) => {
        const timeout = setTimeout(() => socket.destroy(), 1000);
        socket.once("close", () => {
          clearTimeout(timeout);
          resolve();
        });
        drain();
      });
    },
  };
}
