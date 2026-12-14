import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const profiles = { develop: "test", release: "staging", master: "production" };

export function loadEnvironment(env = process.env) {
  const name = env.APP_ENV || profiles[env.GIT_BRANCH] || "dev";
  const profile = name === "prod" ? "production" : name;
  if (profile !== "dev" && !Object.values(profiles).includes(profile)) return env;
  const file = new URL(profile === "dev" ? "../.env" : `../.env.${profile}`, import.meta.url);
  const defaults = profile === "dev" && !existsSync(file) ? {} : parseEnv(readFileSync(file, "utf8"));
  return { ...defaults, ...env, APP_ENV: env.APP_ENV || defaults.APP_ENV || profile };
}
