import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const profiles = { develop: "test", release: "staging", master: "production" };

function localBranch() {
  if (!existsSync(new URL("../.git", import.meta.url))) return;
  const result = spawnSync("git", ["branch", "--show-current"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  });
  return result.stdout?.trim();
}

export function loadEnvironment(env = process.env) {
  const name = env.APP_ENV || profiles[env.GIT_BRANCH || localBranch()];
  const profile = name === "prod" ? "production" : name;
  if (!Object.values(profiles).includes(profile)) return env;
  const file = new URL(`../.env.${profile}`, import.meta.url);
  const defaults = parseEnv(readFileSync(file, "utf8"));
  return { ...defaults, ...env, APP_ENV: env.APP_ENV || defaults.APP_ENV };
}
