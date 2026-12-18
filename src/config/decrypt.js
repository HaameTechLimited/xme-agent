import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { RequestError } from "../errors.js";

const prefix = "HCSENC@[";

export function decrypt(value, password) {
  const wrapped = value.trim();
  if (!wrapped.startsWith(prefix)) return value;
  if (!password?.trim()) throw new RequestError(500, "jasypt_password_missing");

  // CRM Jasypt PBEWITHHMACSHA512ANDAES_256：16 字节盐、16 字节 IV、AES 密文。
  try {
    const encoded = wrapped.slice(prefix.length, -1);
    const data = Buffer.from(encoded, "base64");
    if (!wrapped.endsWith("]") || data.length < 48 || data.toString("base64") !== encoded) throw new Error();
    const key = pbkdf2Sync(password, data.subarray(0, 16), 1000, 32, "sha512");
    const decipher = createDecipheriv("aes-256-cbc", key, data.subarray(16, 32));
    const clear = Buffer.concat([decipher.update(data.subarray(32)), decipher.final()]);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(clear);
    if (!text.trim()) throw new Error();
    return text;
  } catch {
    throw new RequestError(500, "config_decryption_failed");
  }
}
