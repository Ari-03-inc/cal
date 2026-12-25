import { rmSync } from "node:fs";
import { AiError } from "@cal/ai";
import { readJsonFileStrictly, writeJsonFile } from "./files";
import { isObject } from "./input";

/*
 * API keys, encrypted one by one in a file that only the main process reads. When the
 * system can't encrypt, nothing is stored or read: a key is never written as plain text.
 * And while the file can't be read, nothing is written: that would lose the keys in it.
 */

// Encryption by the operating system. The app passes `keychainCrypto`; tests pass their own.
export interface VaultCrypto {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(data: Buffer): string;
}

export interface Vault {
  available(): boolean;
  // Both throw "vault_unavailable" when this device can't encrypt or decrypt, or when the file
  // is there but can't be read.
  get(connectionId: string): string | undefined;
  set(connectionId: string, secretJson: string): void;
  // Needs no encryption, but throws "vault_unavailable" too if the file can't be read or
  // written: the key would still be there.
  delete(connectionId: string): void;
  // Removes the whole file, whatever state it is in.
  clear(): void;
}

export function createVault(file: string, crypto: VaultCrypto): Vault {
  const available = () => {
    try {
      return crypto.available();
    } catch {
      return false;
    }
  };
  // Connection id to encrypted secret, in base64.
  const read = () => {
    const stored = readJsonFileStrictly(file);
    const secrets = new Map<string, string>();
    if (stored === undefined) return secrets;
    if (!isObject(stored)) throw new Error("Not a vault");
    for (const [id, value] of Object.entries(stored)) {
      if (typeof value !== "string") throw new Error("Not a vault");
      secrets.set(id, value);
    }
    return secrets;
  };
  const write = (secrets: Map<string, string>) => writeJsonFile(file, Object.fromEntries(secrets));
  // What went wrong stays out of the error, in case it quotes the secret.
  const sanitized = <T>(work: () => T): T => {
    try {
      return work();
    } catch {
      throw new AiError("vault_unavailable");
    }
  };
  const guarded = <T>(work: () => T): T => {
    if (!available()) throw new AiError("vault_unavailable");
    return sanitized(work);
  };

  return {
    available,
    get: (connectionId) =>
      guarded(() => {
        const secret = read().get(connectionId);
        return secret === undefined ? undefined : crypto.decrypt(Buffer.from(secret, "base64"));
      }),
    set: (connectionId, secretJson) =>
      guarded(() => write(read().set(connectionId, crypto.encrypt(secretJson).toString("base64")))),
    delete: (connectionId) =>
      sanitized(() => {
        const secrets = read();
        if (secrets.delete(connectionId)) write(secrets);
      }),
    clear: () => rmSync(file, { force: true }),
  };
}
