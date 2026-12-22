import {
  type AiCache,
  type AiConnectionPublic,
  type AiPreferences,
  type CatalogModel,
  parseAiCacheReport,
  parseAiConnections,
  parseAiPreferences,
} from "@cal/ai";

/*
 * AI settings, connections (without their keys) and cached model lists, in this device's
 * own key-value storage. They are never synced. The Mac's main/ai/store.ts keeps the same.
 */

const STATE_KEY = "ai.state";
const VERSION = 1;

export interface AiStored {
  preferences: AiPreferences;
  connections: readonly AiConnectionPublic[];
  cache: AiCache;
}

export interface AiStore {
  // What was there at launch. "failed": something was saved but couldn't be read, so there
  // may be keys in the Keychain whose connections are missing here.
  readonly loaded: "ok" | "empty" | "failed";
  get(): AiStored;
  // Saves the parts given, then keeps them; if saving fails, nothing changes.
  update(patch: Partial<AiStored>): void;
}

// What the settings are saved in: SQLite on the device, a Map in fixtures and tests.
export interface TextStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function memoryStorage(): TextStorage {
  const items = new Map<string, string>();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
  };
}

// Makes connections and cached models agree. The connection has the last word on whose models
// they are. When some or all of its list is gone, damaged, or isn't its own, the rest is kept
// but no longer counts as fresh, so it is fetched again.
function reconcile(
  connections: readonly AiConnectionPublic[],
  cache: AiCache,
  damaged: ReadonlySet<string>,
): Pick<AiStored, "connections" | "cache"> {
  const entries: [string, CatalogModel[]][] = [];
  const reconciled = connections.map((connection) => {
    const { id, provider, authKind, modelCount } = connection;
    const cached = Object.hasOwn(cache.models, id) ? cache.models[id] : undefined;
    const own = (cached ?? []).filter(
      (model) =>
        model.connectionId === id && model.provider === provider && model.authKind === authKind,
    );
    const whole =
      !damaged.has(id) &&
      cached !== undefined &&
      cached.length === own.length &&
      own.length === modelCount;
    if (whole || own.length > 0) entries.push([id, own]);
    if (whole) return connection;
    const { lastRefreshedAt: _stale, ...rest } = connection;
    return { ...rest, modelCount: own.length };
  });
  return { connections: reconciled, cache: { ...cache, models: Object.fromEntries(entries) } };
}

function read(storage: TextStorage): {
  loaded: AiStore["loaded"];
  parts: Record<string, unknown>;
} {
  try {
    const text = storage.getItem(STATE_KEY);
    if (text === null) return { loaded: "empty", parts: {} };
    const saved: unknown = JSON.parse(text);
    if (typeof saved === "object" && saved !== null && !Array.isArray(saved))
      return { loaded: "ok", parts: { ...saved } };
  } catch {
    // The database refused, or what it had isn't JSON.
  }
  return { loaded: "failed", parts: {} };
}

export function createAiStore(storage: TextStorage): AiStore {
  // Each part that can't be read starts over on its own: AI off, no connections, no models.
  const { loaded, parts } = read(storage);
  const { cache, damaged } = parseAiCacheReport(parts.cache);
  let stored: AiStored = {
    preferences: parseAiPreferences(parts.preferences),
    ...reconcile(parseAiConnections(parts.connections), cache, damaged),
  };
  return {
    loaded,
    get: () => stored,
    update: (patch) => {
      const next = { ...stored, ...patch };
      storage.setItem(STATE_KEY, JSON.stringify({ version: VERSION, ...next }));
      stored = next;
    },
  };
}
