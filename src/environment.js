import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const profiles = { develop: "test", release: "staging", master: "prod" };

function localBranch() {
  if (!existsSync(new URL("../.git", import.meta.url))) return;
  const result = spawnSync("git", ["branch", "--show-current"], {
    cwd: new URL("../", import.meta.url), encoding: "utf8",
  });
  return result.stdout?.trim();
}

export function loadEnvironment(env = process.env) {
  const profile = env.APP_ENV || profiles[env.GIT_BRANCH || localBranch()];
  if (!Object.values(profiles).includes(profile)) return env;
  const file = new URL(`../config/application-${profile}.env`, import.meta.url);
  return { ...parseEnv(readFileSync(file, "utf8")), ...env, APP_ENV: profile };
}
