import {
  type AiCache,
  type AiConnectionPublic,
  type AiPreferences,
  type CatalogModel,
  parseAiCacheReport,
  parseAiConnections,
  parseAiPreferences,
} from "@cal/ai";
import { readJsonFile, writeJsonFile } from "./files";
import { isObject } from "./input";

/*
 * AI settings, connections (without their keys) and cached model lists. They belong to
 * this device and are never synced.
 */

const VERSION = 1;

// How OpenAI knows this copy of Cal. Not secret, and unlike a connection it stays when the
// user signs out.
export interface ChatGptHost {
  // The same for every sign-in from this device.
  hostId?: string;
  // The client of a sign-in that didn't finish, so the next one can take it up. `consent`
  // when it stopped because the user's plan wasn't shared.
  registration?: { clientId: string; consent?: boolean };
}

export interface AiStored {
  preferences: AiPreferences;
  connections: readonly AiConnectionPublic[];
  cache: AiCache;
  chatgpt: ChatGptHost;
}

function parseHost(value: unknown): ChatGptHost {
  if (!isObject(value)) return {};
  const { hostId, registration } = value;
  return {
    ...(typeof hostId === "string" && hostId && { hostId }),
    ...(isObject(registration) &&
      typeof registration.clientId === "string" &&
      registration.clientId && {
        registration: {
          clientId: registration.clientId,
          ...(registration.consent === true && { consent: true }),
        },
      }),
  };
}

export interface AiStore {
  get(): AiStored;
  // Saves the parts given, then keeps them; if saving fails, nothing changes.
  update(patch: Partial<AiStored>): void;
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
    // `damaged` catches lists where malformed entries were discarded even if `modelCount` was 0.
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

export function createAiStore(file: string): AiStore {
  const saved = readJsonFile(file);
  // Each part that can't be read starts over on its own: AI off, no connections, no models.
  const parts: Record<string, unknown> =
    typeof saved === "object" && saved !== null ? { ...saved } : {};
  const { cache, damaged } = parseAiCacheReport(parts.cache);
  let stored: AiStored = {
    preferences: parseAiPreferences(parts.preferences),
    ...reconcile(parseAiConnections(parts.connections), cache, damaged),
    chatgpt: parseHost(parts.chatgpt),
  };
  return {
    get: () => stored,
    update: (patch) => {
      const next = { ...stored, ...patch };
      writeJsonFile(file, { version: VERSION, ...next });
      stored = next;
    },
  };
}
