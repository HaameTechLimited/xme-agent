import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { defaults } from "./defaults.js";
import { decrypt } from "./decrypt.js";

export function loadEnvironment(env = process.env) {
  const profile = env.APP_ENV || (env.NODE_ENV === "production" ? "production" : "dev");
  if (profile !== "dev" || env.NODE_ENV === "production") return { ...env, APP_ENV: profile };

  const file = new URL("../../.env", import.meta.url);
  const local = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
  return { ...local, ...env, APP_ENV: profile };
}

export function loggingConfig(env) {
  return {
    profile: env.APP_ENV || env.NODE_ENV || "local",
    level: env.LOG_LEVEL?.trim().toLowerCase() || defaults.logLevel,
    destination: env.HCS_LOGSTASH_DESTINATION?.trim(),
  };
}

function required(environment, name) {
  if (!environment[name]?.trim()) throw new Error(`Missing ${name}`);
  return environment[name];
}

export function databaseOptions(address, user, password) {
  const url = URL.parse(address.replace(/^jdbc:/, ""));
  if (!url || url.protocol !== "mysql:" || !url.hostname || url.username || url.password ||
      url.hash || !/^\/[^/]+$/.test(url.pathname) || [...url.searchParams.keys()].some(k => /^(user(name)?|password)$/i.test(k))) {
    throw new Error("Invalid DATABASE_URL");
  }
  // JDBC 参数不能直接透传给 mysql2，只映射连接地址与 TLS 设置。
  const sslMode = url.searchParams.get("sslMode")?.toUpperCase();
  const tls = sslMode ? sslMode !== "DISABLED" : ["useSSL", "requireSSL", "ssl"].some(
    key => url.searchParams.get(key)?.toLowerCase() === "true"
  );
  return {
    host: url.hostname.replace(/^\[|\]$/g, ""),
    ...(url.port && { port: Number(url.port) }),
    database: decodeURIComponent(url.pathname.slice(1)),
    user, password,
    ...(tls && { ssl: { rejectUnauthorized: true } }),
  };
}

export function runtimeConfig(environment) {
  const secret = name => decrypt(required(environment, name), environment.JASYPT_ENCRYPTOR_PASSWORD);
  const database = databaseOptions(
    secret("DATABASE_URL"),
    secret("DATABASE_USERNAME"),
    secret("DATABASE_PASSWORD"),
  );
  const port = Number(environment.PORT ?? defaults.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");

  return {
    database,
    crmClientUrl: required(environment, "CRM_CLIENT_URL"),
    saasUrl: required(environment, "HCS_SAAS_URL"),
    saasToken: secret("HCS_SAAS_XME_AGENT_SERVICE_TOKEN"),
    routerUrl: environment.OPENROUTER_BASE_URL?.trim() || defaults.openRouterBaseUrl,
    routerKey: secret("OPENROUTER_API_KEY"),
    host: environment.HOST?.trim() || defaults.host,
    port,
  };
}
