import { AiError, type AuthKind, type ProviderId } from "@cal/ai";
import type * as SecureStore from "expo-secure-store";

/*
 * API keys in the iOS Keychain, one item per connection, on this device only: they are in
 * no backup or iCloud Keychain. A key is never written anywhere else, and whatever goes
 * wrong here is reported without the Keychain's own words, which could quote it.
 *
 * The Keychain can't be asked what it holds, so one more item lists the ids of the
 * connections with a key. With it every key can be found and deleted, even when the
 * connections themselves, which are kept elsewhere, are lost.
 */

// The key, and whose it is, so an edited connection can't send it to another provider.
export interface AiSecret {
  provider: ProviderId;
  authKind: AuthKind;
  apiKey: string;
}

export interface ClearedKeys {
  deleted: string[];
  // What is still there, or may be. Its id can be one no connection has.
  failed: { id: string; error: unknown }[];
}

export interface AiVault {
  available(): Promise<boolean>;
  // undefined when there is no key, or what's there can't be understood. All of these throw
  // "vault_unavailable" when the Keychain refuses.
  get(connectionId: string): AiSecret | undefined;
  set(connectionId: string, secret: AiSecret): void;
  delete(connectionId: string): Promise<void>;
  // Deletes these keys and every other one Cal has saved. One that can't be deleted doesn't
  // stop the rest, and is tried again the next time. Never throws.
  clearAll(knownIds: readonly string[]): Promise<ClearedKeys>;
}

// The part of expo-secure-store used here; tests pass their own.
export type KeychainStore = Pick<
  typeof SecureStore,
  | "isAvailableAsync"
  | "getItem"
  | "setItem"
  | "deleteItemAsync"
  | "AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY"
>;

const INDEX = "cal.ai.index";
const itemName = (connectionId: string) => `cal.ai.key.${connectionId}`;

const isSecret = (value: unknown): value is AiSecret =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  ["provider", "authKind", "apiKey"].every((key) => Object.hasOwn(value, key)) &&
  "provider" in value &&
  typeof value.provider === "string" &&
  "authKind" in value &&
  typeof value.authKind === "string" &&
  "apiKey" in value &&
  typeof value.apiKey === "string" &&
  value.apiKey !== "";

export function createAiVault(keychain: KeychainStore): AiVault {
  const options = { keychainAccessible: keychain.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };
  const guarded = <T>(work: () => T): T => {
    try {
      return work();
    } catch {
      throw new AiError("vault_unavailable");
    }
  };
  const removeItem = async (name: string) => {
    try {
      await keychain.deleteItemAsync(name, options);
    } catch {
      throw new AiError("vault_unavailable");
    }
  };
  // The ids of every connection with a key. It may name one whose key is already gone, but
  // never misses one. Malformed inventory is a read failure so clearAll never reports false success.
  const readIndex = (): string[] => {
    const text = guarded(() => keychain.getItem(INDEX, options));
    if (text === null) return [];
    let saved: unknown;
    try {
      saved = JSON.parse(text);
    } catch {
      throw new AiError("vault_unavailable");
    }
    if (!Array.isArray(saved) || !saved.every((id) => typeof id === "string"))
      throw new AiError("vault_unavailable");
    return saved;
  };
  const writeIndex = (ids: readonly string[]) =>
    guarded(() => keychain.setItem(INDEX, JSON.stringify(ids), options));
  return {
    available: () => keychain.isAvailableAsync().catch(() => false),
    get(connectionId) {
      const text = guarded(() => keychain.getItem(itemName(connectionId), options));
      if (text === null) return undefined;
      try {
        const saved: unknown = JSON.parse(text);
        if (isSecret(saved)) return saved;
      } catch {
        // Damaged is as good as gone. The parser's own error would quote the key.
      }
      return undefined;
    },
    set(connectionId, { provider, authKind, apiKey }) {
      // Listed first, so there is never a key the list doesn't have.
      const listed = readIndex();
      if (!listed.includes(connectionId)) writeIndex([...listed, connectionId]);
      guarded(() =>
        keychain.setItem(
          itemName(connectionId),
          JSON.stringify({ provider, authKind, apiKey }),
          options,
        ),
      );
    },
    async delete(connectionId) {
      await removeItem(itemName(connectionId));
      try {
        const listed = readIndex();
        if (listed.includes(connectionId)) writeIndex(listed.filter((id) => id !== connectionId));
      } catch {
        // The key is gone, which is what was asked. An id left in the list does no harm.
      }
    },
    async clearAll(knownIds) {
      const deleted: string[] = [];
      const failed: ClearedKeys["failed"] = [];
      let listed: string[] = [];
      try {
        listed = readIndex();
      } catch (error) {
        // There may be keys nobody knows of, so this can't be reported as everything gone.
        failed.push({ id: INDEX, error });
      }
      await Promise.all(
        [...new Set([...knownIds, ...listed])].map((id) =>
          removeItem(itemName(id)).then(
            () => void deleted.push(id),
            (error: unknown) => void failed.push({ id, error }),
          ),
        ),
      );
      try {
        if (failed.length === 0) await removeItem(INDEX);
        // A list that couldn't be read is left as it is.
        else if (!failed.some(({ id }) => id === INDEX)) writeIndex(failed.map(({ id }) => id));
      } catch {
        // It only names keys that are gone, or that will be tried again.
      }
      return { deleted, failed };
    },
  };
}
