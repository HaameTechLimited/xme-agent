import assert from "node:assert/strict";
import { test } from "node:test";
import { loadEnvironment } from "../src/environment.js";
import { createRuntime } from "../src/runtime.js";

test("local startup defaults to dev even on a deployment branch checkout", () => {
  const env = loadEnvironment({ CRM_CLIENT_URL: "http://localhost:8089" });
  assert.equal(env.APP_ENV, "dev");
  assert.equal(env.CRM_CLIENT_URL, "http://localhost:8089");
  assert.equal(loadEnvironment({ APP_ENV: "dev", GIT_BRANCH: "master" }).APP_ENV, "dev");
});

test("缺少 CRM Client 地址时启动错误指出需要注入的变量", async () => {
  await assert.rejects(createRuntime({ DATABASE_URL: "mysql://localhost/xme_agent_test" }), {
    message: "Missing CRM_CLIENT_URL",
  });
});

test("each deployment branch selects its own SaaS endpoint", () => {
  for (const [branch, profile, url] of [
    ["develop", "test", "https://saas.hcs55.com:38443"],
    ["release", "staging", "https://saas-staging.hcs55.com"],
    ["master", "prod", "https://saas-bked.haame.com"],
  ]) {
    const env = loadEnvironment({ GIT_BRANCH: branch, NODE_ENV: "production" });
    assert.equal(env.APP_ENV, profile);
    assert.equal(env.HCS_SAAS_URL, url);
    assert.equal(env.CRM_CLIENT_URL, undefined);
    assert.equal(env.DATABASE_URL, undefined);
  }
});

test("runtime overrides take precedence and local settings stay isolated", () => {
  for (const APP_ENV of ["prod", "production"]) {
    assert.equal(loadEnvironment({ APP_ENV, GIT_BRANCH: "develop" }).HCS_SAAS_URL, "https://saas-bked.haame.com");
  }
  const env = loadEnvironment({ GIT_BRANCH: "master", APP_ENV: "test" });
  assert.equal(env.HCS_SAAS_URL, "https://saas.hcs55.com:38443");
  assert.equal(loadEnvironment({ ...env, HCS_SAAS_URL: "http://localhost" }).HCS_SAAS_URL, "http://localhost");
  assert.equal(loadEnvironment({ GIT_BRANCH: "feature-xme-ai" }).APP_ENV, "dev");
});
