import assert from "node:assert/strict";
import { test } from "node:test";
import { databaseOptions, loadEnvironment, loggingConfig, runtimeConfig } from "../src/config/index.js";
import { createRuntime } from "../src/runtime.js";

test("本地默认使用 dev，进程变量优先", () => {
  const env = loadEnvironment({ CRM_CLIENT_URL: "http://localhost:8089" });
  assert.equal(env.APP_ENV, "dev");
  assert.equal(env.CRM_CLIENT_URL, "http://localhost:8089");
});

const database = {
  DATABASE_URL: "jdbc:mysql://localhost:3307/crm_test?useSSL=true&allowMultiQueries=true",
  DATABASE_USERNAME: "test-user",
  DATABASE_PASSWORD: "a@#:/%?b",
};

test("共享 JDBC 地址，账号和密码原样传给 mysql2", () => {
  assert.deepEqual(databaseOptions(...Object.values(database)), {
    host: "localhost", port: 3307, database: "crm_test", user: "test-user", password: "a@#:/%?b",
    ssl: { rejectUnauthorized: true },
  });
  assert.equal(databaseOptions("mysql://localhost/db", "user", "pwd").port, undefined);
  assert.throws(() => databaseOptions("mysql://user:pass@localhost/db"), /^Error: Invalid DATABASE_URL$/);
});

test("任一数据库配置缺失时在连接之前报错", async () => {
  for (const name of Object.keys(database)) {
    await assert.rejects(createRuntime({ ...database, [name]: "" }), { message: `Missing ${name}` });
  }
});

test("缺少 CRM Client 地址时启动错误指出需要注入的变量", async () => {
  await assert.rejects(createRuntime(database), {
    message: "Missing CRM_CLIENT_URL",
  });
});

test("部署时只读取注入的环境变量，不加载本地配置", () => {
  for (const APP_ENV of ["test", "staging", "prod", "production"]) {
    const env = { APP_ENV, HCS_SAAS_URL: "https://saas.example.org" };
    assert.deepEqual(loadEnvironment(env), env);
    assert.deepEqual(loadEnvironment({ APP_ENV }), { APP_ENV });
  }
  assert.deepEqual(loadEnvironment({ NODE_ENV: "production" }), {
    NODE_ENV: "production", APP_ENV: "production",
  });
  const container = { NODE_ENV: "production", APP_ENV: "dev" };
  assert.deepEqual(loadEnvironment(container), container);
});

test("公共默认值按项覆盖", () => {
  const env = loadEnvironment({
    APP_ENV: "test", ...database, CRM_CLIENT_URL: "http://localhost", HCS_SAAS_URL: "https://saas.example.org",
    HCS_SAAS_XME_AGENT_SERVICE_TOKEN: "test-token", OPENROUTER_API_KEY: "test-key",
  });
  const config = runtimeConfig(env);
  assert.equal(config.port, 8092);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.routerUrl, "https://openrouter.ai/api/v1");
  assert.equal(loggingConfig(env).level, "info");

  const override = { ...env, PORT: "9000", LOG_LEVEL: "DEBUG", OPENROUTER_BASE_URL: "http://localhost/api" };
  assert.equal(runtimeConfig(override).port, 9000);
  assert.equal(runtimeConfig(override).saasUrl, config.saasUrl);
  assert.equal(runtimeConfig(override).routerUrl, override.OPENROUTER_BASE_URL);
  assert.equal(loggingConfig(override).level, "debug");
  assert.throws(() => runtimeConfig({ ...env, PORT: "65536" }), /Invalid PORT/);
  assert.throws(() => runtimeConfig({ ...env, HCS_SAAS_URL: undefined }), /Missing HCS_SAAS_URL/);
});
