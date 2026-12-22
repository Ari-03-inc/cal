import { safeStorage } from "electron";
import type { VaultCrypto } from "./vault";

// Encrypts with a key that macOS keeps in the Keychain.
export const keychainCrypto: VaultCrypto = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (data) => safeStorage.decryptString(data),
};

// For fixture launches: looks like a working vault, but refuses to keep anything, and
// never makes macOS ask about the Keychain.
export const fixtureCrypto: VaultCrypto = {
  available: () => true,
  encrypt: () => {
    throw new Error("Fixture launches store no keys");
  },
  decrypt: () => {
    throw new Error("Fixture launches store no keys");
  },
};
