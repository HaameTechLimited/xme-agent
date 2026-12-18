export const defaults = {
  host: "127.0.0.1",
  port: 8092,
  logLevel: "info",
  openRouterBaseUrl: "https://openrouter.ai/api/v1",
  pool: {
    timezone: "Z",
    connectTimeout: 5000,
    connectionLimit: 10,
    queueLimit: 50,
  },
};
