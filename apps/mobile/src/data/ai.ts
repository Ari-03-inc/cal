import { randomUUID } from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import { SQLiteStorage } from "expo-sqlite/kv-store";
import { createAiService } from "./aiService";
import { createAiStore, memoryStorage, type TextStorage } from "./aiStore";
import { createAiVault, type KeychainStore } from "./aiVault";
import { fixture } from "./cal";

/*
 * The app's AI service, created once. Keys go in the Keychain and everything else in this
 * device's own database, apart from the synced one. Off until the first account is connected in Settings > AI.
 */

function deviceStorage(): TextStorage {
  const db = new SQLiteStorage("cal-ai.db");
  return {
    getItem: (key) => db.getItemSync(key),
    setItem: (key, value) => db.setItemSync(key, value),
  };
}

const refused = () => {
  throw new Error("Fixture launches store no keys");
};
// For fixture launches, which never touch the real Keychain.
const fixtureKeychain: KeychainStore = {
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  isAvailableAsync: async () => true,
  getItem: () => null,
  setItem: refused,
  deleteItemAsync: async () => undefined,
};

export const ai = createAiService({
  vault: createAiVault(fixture ? fixtureKeychain : SecureStore),
  store: createAiStore(fixture ? memoryStorage() : deviceStorage()),
  newId: randomUUID,
  // A fixture launch is offline.
  ...(fixture && { fetch: () => Promise.reject(new Error("Offline")) }),
});
