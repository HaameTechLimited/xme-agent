export const modes = { dev: "Remote · Dev", test: "Remote · Test", staging: "Remote · Staging" };

export function remoteConfig(mode) {
  if (!Object.hasOwn(modes, mode)) throw new Error("Unknown remote environment");
  const prefix = "XME_EVAL_" + mode.toUpperCase() + "_";
  return { url: process.env[prefix + "URL"], token: process.env[prefix + "TOKEN"],
    customerId: process.env[prefix + "CUSTOMER_ID"] };
}
