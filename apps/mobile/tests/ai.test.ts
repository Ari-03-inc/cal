import { beforeEach, describe, expect, test } from "bun:test";
import type { FetchLike } from "@cal/ai";
import { createAiService } from "../src/data/aiService";
import { createAiStore, memoryStorage, type TextStorage } from "../src/data/aiStore";
import { createAiVault, type KeychainStore } from "../src/data/aiVault";

// The AI service on iPhone and iPad, with a pretend Keychain, storage and provider.

const KEY = "sk-proj-abcdefghijklmnop72F9";
const OTHER_KEY = "sk-proj-qrstuvwxyz0123456789AAAA";

const DEVICE_ONLY = 7;
let items: Map<string, string>;
let keychainOptions: unknown[];
let locked: boolean;
// The items that refuse to be deleted.
let stuck: Set<string>;
// Set to hold deletions until it resolves.
let deleting: Promise<void> | undefined;
// Set to hold the answer to whether there is a Keychain.
let checking: Promise<void> | undefined;
const keychain: KeychainStore = {
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: DEVICE_ONLY,
  isAvailableAsync: async () => {
    await checking;
    return true;
  },
  getItem: (name) => {
    if (locked) throw new Error("Keychain said: secret");
    return items.get(name) ?? null;
  },
  setItem: (name, value, options) => {
    if (locked) throw new Error(`Keychain refused ${value}`);
    keychainOptions.push(options);
    items.set(name, value);
  },
  deleteItemAsync: async (name) => {
    await deleting;
    if (locked || stuck.has(name)) throw new Error("Keychain is locked");
    items.delete(name);
  },
};

let storage: TextStorage;
let saved: string;
let requests: { url: string; headers: Headers }[];
let respond: (url: string) => Response | Promise<Response>;
const models = (...ids: string[]) =>
  Response.json({ data: ids.map((id, index) => ({ id, created: 100 - index })) });
const fetch: FetchLike = async (url, init) => {
  requests.push({ url, headers: new Headers(init.headers) });
  return respond(url);
};
// The connections with a key in the Keychain, and the ones its own list names.
const keysOf = () =>
  [...items.keys()].filter((name) => name.startsWith("cal.ai.key.")).map((name) => name.slice(11));
const listed = (): unknown => JSON.parse(items.get("cal.ai.index") ?? "[]");
let ids = 0;
const launch = () =>
  createAiService({
    vault: createAiVault(keychain),
    store: createAiStore(storage),
    newId: () => `id-${++ids}`,
    fetch,
  });
const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error("Expected a rejection");
    },
    (error: unknown) => error,
  );
const ask = (requestId = "r") => ({ requestId, role: "fast" as const, system: "", prompt: "Hi" });

beforeEach(() => {
  items = new Map();
  keychainOptions = [];
  locked = false;
  stuck = new Set();
  deleting = undefined;
  checking = undefined;
  requests = [];
  ids = 0;
  respond = () => models("gpt-6.3-astra", "gpt-6.1-sol");
  const memory = memoryStorage();
  saved = "";
  storage = {
    getItem: memory.getItem,
    setItem: (key, value) => {
      saved = value;
      memory.setItem(key, value);
    },
  };
});

describe("the Keychain", () => {
  const secret = { provider: "openai", authKind: "api_key", apiKey: KEY } as const;

  test("holds one item per connection, on this device only", async () => {
    const vault = createAiVault(keychain);
    vault.set("a", secret);
    vault.set("b", { ...secret, apiKey: OTHER_KEY });
    expect(keysOf()).toEqual(["a", "b"]);
    expect(listed()).toEqual(["a", "b"]);
    // Two keys, and the list of them written before each.
    expect(keychainOptions).toEqual(Array(4).fill({ keychainAccessible: DEVICE_ONLY }));
    expect(vault.get("a")).toEqual(secret);
    await vault.delete("a");
    expect(vault.get("a")).toBeUndefined();
    expect(listed()).toEqual(["b"]);
    // Nobody has to know of "b" for it to go, and the list goes last.
    expect(await vault.clearAll([])).toEqual({ deleted: ["b"], failed: [] });
    expect(items.size).toBe(0);
  });

  test("keeps the keys it couldn't delete on its list, and deletes the rest", async () => {
    const vault = createAiVault(keychain);
    for (const id of ["a", "b", "c"]) vault.set(id, secret);
    stuck.add("cal.ai.key.b");
    const { deleted, failed } = await vault.clearAll(["a", "b"]);
    expect(deleted.toSorted()).toEqual(["a", "c"]);
    expect(failed).toEqual([
      { id: "b", error: expect.objectContaining({ code: "vault_unavailable" }) },
    ]);
    expect(keysOf()).toEqual(["b"]);
    expect(listed()).toEqual(["b"]);
  });

  test("an unreadable list isn't reported as everything gone", async () => {
    createAiVault(keychain).set("a", secret);
    const vault = createAiVault({
      ...keychain,
      getItem: () => {
        throw new Error("Keychain said: secret");
      },
    });
    const { deleted, failed } = await vault.clearAll(["a"]);
    expect(deleted).toEqual(["a"]);
    expect(failed).toHaveLength(1);
    // Still there, for the next try.
    expect(listed()).toEqual(["a"]);
  });

  test("a damaged item is no key, and a refusal isn't quoted", async () => {
    const vault = createAiVault(keychain);
    for (const text of ["", KEY, "null", "[]", '{"apiKey":3}', `{"apiKey":"${KEY}"}`]) {
      items.set("cal.ai.key.a", text);
      expect(vault.get("a")).toBeUndefined();
    }
    locked = true;
    const refused = expect.objectContaining({ code: "vault_unavailable" });
    expect(() => vault.get("a")).toThrow(refused);
    expect(() => vault.set("a", secret)).toThrow(refused);
    expect(await rejection(vault.delete("a"))).toEqual(refused);
    const { deleted, failed } = await vault.clearAll(["a"]);
    expect(deleted).toEqual([]);
    expect(failed.map(({ error }) => error)).toEqual([refused, refused]);
    expect(failed.map(({ error }) => String(error)).join()).not.toContain(KEY);
  });
});

describe("connections", () => {
  test("a key goes to the Keychain and its provider, and nowhere else", async () => {
    const ai = launch();
    const connection = await ai.connectApiKey({ provider: "openai", apiKey: ` ${KEY} ` });
    expect(connection).toMatchObject({ id: "id-1", label: "OpenAI", keyHint: "…72F9" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(saved).not.toContain(KEY);
    expect(JSON.stringify(ai.state())).not.toContain(KEY);
    // And it is all there the next time the app starts.
    expect(launch().state()).toMatchObject({
      enabled: true,
      connections: [{ id: "id-1", modelCount: 2 }],
      models: [{ modelId: "gpt-6.3-astra" }, { modelId: "gpt-6.1-sol" }],
    });
    // The same key again is the same connection.
    await ai.connectApiKey({ provider: "openai", apiKey: KEY, label: "Work" });
    expect(ai.state().connections.map(({ id, label }) => [id, label])).toEqual([["id-1", "Work"]]);
  });

  test("the first key turns AI on; later ones and the same one again leave it alone", async () => {
    const ai = launch();
    const first = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    expect(ai.state().enabled).toBe(true);
    ai.setEnabled(false);
    await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    const second = await ai.connectApiKey({ provider: "openai", apiKey: OTHER_KEY });
    expect(ai.state().connections).toHaveLength(2);
    expect(ai.state().enabled).toBe(false);
    await ai.disconnect(first.id);
    await ai.disconnect(second.id);
    await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    expect(ai.state().enabled).toBe(true);
  });

  // Lists that answer when told to.
  function heldList() {
    const { promise, resolve } = Promise.withResolvers<Response>();
    respond = () => promise;
    return () => resolve(models("gpt-6.1-sol"));
  }

  test("a second account started with AI off leaves it off, though the first is gone", async () => {
    const ai = launch();
    const { id } = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    ai.setEnabled(false);
    const answer = heldList();
    const adding = ai.connectApiKey({ provider: "openai", apiKey: OTHER_KEY });
    await ai.disconnect(id);
    answer();
    const added = await adding;
    for (const service of [ai, launch()])
      expect(service.state()).toMatchObject({ enabled: false, connections: [{ id: added.id }] });
  });

  test("nor does a first account undo AI being turned off meanwhile", async () => {
    const ai = launch();
    const answer = heldList();
    const adding = ai.connectApiKey({ provider: "openai", apiKey: KEY });
    ai.setEnabled(false);
    answer();
    await adding;
    expect(ai.state().connections).toHaveLength(1);
    expect(ai.state().enabled).toBe(false);
  });

  test("without an account AI is off, whatever the switch was left at", async () => {
    const ai = launch();
    ai.setEnabled(true);
    expect([ai.state().enabled, launch().state().enabled]).toEqual([false, false]);
    const { id } = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    expect(ai.state().enabled).toBe(true);
    expect((await ai.disconnect(id)).enabled).toBe(false);
    await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    expect(ai.state().enabled).toBe(true);
    expect((await ai.clearAllConnections()).enabled).toBe(false);
  });

  test("a refused key, or a label with a key in it, leaves nothing behind", async () => {
    const ai = launch();
    const attempt = (label?: string) =>
      rejection(ai.connectApiKey({ provider: "openai", apiKey: KEY, label }));
    expect(await attempt(`mine ${KEY.toUpperCase()}`)).toMatchObject({ code: "provider_error" });
    expect(await attempt(OTHER_KEY)).toMatchObject({ code: "provider_error" });
    expect(requests).toEqual([]);
    respond = () => Response.json({ error: { message: `Bad key ${KEY}` } }, { status: 401 });
    const refused = await attempt();
    expect(refused).toMatchObject({ code: "auth_invalid" });
    expect(String(refused)).not.toContain(KEY);
    locked = true;
    requests = [];
    expect(await attempt()).toMatchObject({ code: "vault_unavailable" });
    expect(requests).toEqual([]);
    expect(items.size).toBe(0);
    expect(ai.state().connections).toEqual([]);
  });

  test("disconnecting deletes the key and never moves a role to another account", async () => {
    const ai = launch();
    ai.setEnabled(true);
    const first = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    const second = await ai.connectApiKey({ provider: "openai", apiKey: OTHER_KEY });
    const chosen = { connectionId: first.id, modelId: "gpt-6.1-sol" };
    ai.setDefaultModel("fast", chosen, "low");
    ai.toggleFavorite(chosen);
    await ai.disconnect(first.id);
    expect(keysOf()).toEqual([second.id]);
    const { connections, models: left, preferences } = ai.state();
    expect(connections.map(({ id }) => id)).toEqual([second.id]);
    expect(left.every(({ connectionId }) => connectionId === second.id)).toBe(true);
    expect(preferences.favorites).toEqual([]);
    expect(preferences.defaults.fast).toEqual({ model: chosen, effort: "low" });
    requests = [];
    expect(await rejection(ai.run(ask()))).toMatchObject({ code: "model_not_found" });
    expect(requests).toEqual([]);
    await ai.clearAllConnections();
    expect(items.size).toBe(0);
    expect(ai.state()).toMatchObject({ connections: [], models: [], enabled: false });
    expect(ai.state().preferences.defaults).toEqual({});
  });

  test("a key connected while others are being removed isn't left without a connection", async () => {
    const ai = launch();
    await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    let release = () => {};
    deleting = new Promise((resolve) => {
      release = resolve;
    });
    const cleared = ai.clearAllConnections();
    const connecting = ai.connectApiKey({ provider: "openai", apiKey: OTHER_KEY });
    const outcome = connecting.then(
      () => "connected",
      () => "cancelled",
    );
    await Bun.sleep(5);
    expect(keysOf()).toHaveLength(1);
    release();
    await cleared;
    expect(await outcome).toBe("cancelled");
    expect(items.size).toBe(0);
    expect(ai.state().connections).toEqual([]);
  });

  test("disconnecting stops the same key being connected again, before it is sent", async () => {
    const ai = launch();
    const { id } = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    requests = [];
    let release = () => {};
    checking = new Promise((resolve) => {
      release = resolve;
    });
    const again = rejection(ai.connectApiKey({ provider: "openai", apiKey: KEY }));
    await ai.disconnect(id);
    release();
    expect(await again).toMatchObject({ code: "cancelled" });
    expect(requests).toEqual([]);
    expect(keysOf()).toEqual([]);
    expect(ai.state().connections).toEqual([]);
  });

  test("nothing new is sent with a key while it is being deleted", async () => {
    const ai = launch();
    ai.setEnabled(true);
    const { id } = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    const other = await ai.connectApiKey({ provider: "openai", apiKey: OTHER_KEY });
    const on = (connectionId: string) => ({
      ...ask(),
      model: { connectionId, modelId: "gpt-6.1-sol" },
    });
    for (const [remove, spared] of [
      [() => ai.disconnect(id), other.id],
      [() => ai.clearAllConnections(), undefined],
    ] as const) {
      requests = [];
      let release = () => {};
      deleting = new Promise((resolve) => {
        release = resolve;
      });
      const target = spared ? id : other.id;
      const removed = remove();
      // At once, and later while the Keychain is still at it.
      for (let round = 0; round < 2; round++) {
        expect(await rejection(ai.run(on(target)))).toMatchObject({ code: "cancelled" });
        await ai.refreshModels(target, { force: true });
        const again = ai.connectApiKey({
          provider: "openai",
          apiKey: spared ? KEY : OTHER_KEY,
        });
        expect(await rejection(again)).toMatchObject({ code: "cancelled" });
        await Bun.sleep(1);
      }
      expect(requests).toEqual([]);
      // Another connection isn't held up.
      if (spared) {
        await ai.refreshModels(spared, { force: true });
        expect(requests).toHaveLength(1);
      }
      release();
      await removed;
    }
    expect(items.size).toBe(0);
  });

  test("a key that couldn't be deleted can be used again", async () => {
    const ai = launch();
    const { id } = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    stuck.add(`cal.ai.key.${id}`);
    expect(await rejection(ai.disconnect(id))).toMatchObject({ code: "vault_unavailable" });
    requests = [];
    await ai.refreshModels(id, { force: true });
    expect(requests).toHaveLength(1);
  });

  test("removing all deletes keys whose connections were lost", async () => {
    for (const lose of [
      () => storage.setItem("ai.state", "{oops"),
      () => {
        storage = memoryStorage();
      },
      () => {
        storage = {
          ...memoryStorage(),
          getItem: () => {
            throw new Error("database disk image is malformed");
          },
        };
      },
    ]) {
      await launch().connectApiKey({ provider: "openai", apiKey: KEY });
      expect(keysOf()).toHaveLength(1);
      lose();
      const ai = launch();
      expect(ai.state().connections).toEqual([]);
      await ai.clearAllConnections();
      expect(items.size).toBe(0);
      expect(ai.storageFailed()).toBe(false);
    }
  });

  test("settings that can't be read are told from settings that aren't there", () => {
    expect(createAiStore(storage).loaded).toBe("empty");
    for (const damaged of ["{oops", "null", "[]", "3"]) {
      storage.setItem("ai.state", damaged);
      expect(createAiStore(storage).loaded).toBe("failed");
      expect(launch().storageFailed()).toBe(true);
    }
    storage.setItem("ai.state", "{}");
    expect(createAiStore(storage).loaded).toBe("ok");
    const refusing: TextStorage = {
      ...storage,
      getItem: () => {
        throw new Error("SQLITE_IOERR");
      },
    };
    expect(createAiStore(refusing).loaded).toBe("failed");
  });

  test("removing all keeps only what couldn't be deleted, and moves no role to it", async () => {
    const ai = launch();
    ai.setEnabled(true);
    const first = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    const second = await ai.connectApiKey({ provider: "openai", apiKey: OTHER_KEY });
    const on = ({ id }: { id: string }) => ({ connectionId: id, modelId: "gpt-6.1-sol" });
    ai.setDefaultModel("fast", on(first));
    ai.toggleFavorite(on(first));
    ai.toggleFavorite(on(second));
    stuck.add(`cal.ai.key.${second.id}`);
    let told = ai.state();
    ai.subscribe(() => {
      told = ai.state();
    });
    expect(await rejection(ai.clearAllConnections())).toMatchObject({ code: "vault_unavailable" });
    expect(keysOf()).toEqual([second.id]);
    expect(told).toMatchObject({
      connections: [{ id: second.id, status: "error", lastError: { code: "vault_unavailable" } }],
      preferences: { favorites: [on(second)], defaults: { fast: { model: on(first) } } },
    });
    expect(told.models.every(({ connectionId }) => connectionId === second.id)).toBe(true);
    // The same after a restart: the role runs nothing rather than bill the other account.
    requests = [];
    const later = launch();
    expect(await rejection(later.run(ask()))).toMatchObject({ code: "model_not_found" });
    expect(requests).toEqual([]);
    stuck.clear();
    await later.clearAllConnections();
    expect(items.size).toBe(0);
    expect(later.state()).toMatchObject({ connections: [], preferences: { defaults: {} } });
  });

  test("a list that couldn't be saved doesn't leave its refresh showing", async () => {
    const ai = launch();
    const { id } = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    await ai.connectApiKey({ provider: "openai", apiKey: OTHER_KEY });
    const full = new Error("SQLITE_FULL");
    const { setItem } = storage;
    let writes = 0;
    storage.setItem = (key, value) => {
      if (++writes === 1) throw full;
      setItem(key, value);
    };
    const seen: (readonly string[])[] = [];
    ai.subscribe(() => seen.push(ai.state().refreshing));
    expect(await rejection(ai.refreshModels(undefined, { force: true }))).toBe(full);
    // The other list was still fetched and saved.
    expect(writes).toBe(2);
    expect(seen).toEqual([[id, expect.any(String)], []]);
    expect(ai.state().refreshing).toEqual([]);
  });

  test("an id every object has a property for finds no models that aren't there", async () => {
    for (const id of ["constructor", "toString"]) {
      storage = memoryStorage();
      const ai = createAiService({
        vault: createAiVault(keychain),
        store: createAiStore(storage),
        newId: () => id,
        fetch,
      });
      await ai.connectApiKey({ provider: "openai", apiKey: KEY });
      expect(ai.state().models).toHaveLength(2);
      ai.clearCache();
      expect(ai.state().models).toEqual([]);
      await ai.refreshModels(id, { force: true });
      expect(ai.state().models.map(({ connectionId }) => connectionId)).toEqual([id, id]);
    }
  });

  test("a connection changed on disk can't send its key to another provider", async () => {
    await launch().connectApiKey({ provider: "openai", apiKey: KEY });
    storage.setItem("ai.state", saved.replaceAll('"openai"', '"xai"'));
    const ai = launch();
    ai.setEnabled(true);
    requests = [];
    await ai.refreshModels("id-1", { force: true });
    expect(requests).toEqual([]);
    expect(ai.state().connections[0]).toMatchObject({
      status: "error",
      lastError: { code: "auth_invalid" },
    });
  });

  test("a damaged model list is fetched again, and a damaged file starts over", async () => {
    const first = launch();
    first.setEnabled(true);
    await first.connectApiKey({ provider: "openai", apiKey: KEY });
    requests = [];
    await launch().refreshModels();
    expect(requests).toEqual([]);
    storage.setItem("ai.state", saved.replace('"displayName"', '"name"'));
    const ai = launch();
    expect(ai.state().connections[0]?.lastRefreshedAt).toBeUndefined();
    await ai.refreshModels();
    expect(requests).toHaveLength(1);
    storage.setItem("ai.state", "{oops");
    expect(launch().state()).toMatchObject({ enabled: false, connections: [] });
  });

  test("same-key reconnect is blocked while a disconnect is still settling", async () => {
    const ai = launch();
    const { id } = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    requests = [];
    let finishDelete!: () => void;
    const origDelete = keychain.deleteItemAsync;
    keychain.deleteItemAsync = async (name) => {
      // Simulate native deletion removing the item immediately while the promise stays pending.
      items.delete(name);
      await new Promise<void>((resolve) => {
        finishDelete = resolve;
      });
    };
    const disconnecting = ai.disconnect(id);
    expect(await rejection(ai.connectApiKey({ provider: "openai", apiKey: KEY }))).toMatchObject({
      code: "cancelled",
    });
    expect(requests).toEqual([]);
    finishDelete();
    await disconnecting;
    keychain.deleteItemAsync = origDelete;
    expect(ai.state().connections).toEqual([]);
  });

  test("malformed Keychain inventory fails clearAll instead of reporting false success", async () => {
    const vault = createAiVault(keychain);
    vault.set("c1", { provider: "openai", authKind: "api_key", apiKey: KEY });
    items.set("cal.ai.index", "{corrupt");
    const result = await vault.clearAll([]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]?.id).toBe("cal.ai.index");
    expect(items.get("cal.ai.index")).toBe("{corrupt");
    expect(items.has("cal.ai.key.c1")).toBe(true);
  });
});

describe("while AI is off", () => {
  test("only what the user asks for contacts a provider", async () => {
    const ai = launch();
    const { id } = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    ai.setEnabled(false);
    ai.clearCache();
    requests = [];
    await ai.refreshModels();
    expect(await rejection(ai.run(ask()))).toMatchObject({ code: "disabled" });
    expect(requests).toEqual([]);
    await ai.refreshModels(id, { force: true });
    expect(requests).toHaveLength(1);
  });

  test("turning it off stops requests, and says so to whoever listens", async () => {
    const ai = launch();
    ai.setEnabled(true);
    const { id } = await ai.connectApiKey({ provider: "openai", apiKey: KEY });
    ai.setDefaultModel("fast", { connectionId: id, modelId: "gpt-6.1-sol" });
    let changes = 0;
    ai.subscribe(() => changes++);
    const before = ai.state();
    expect(ai.state()).toBe(before);
    respond = () => new Promise<Response>(() => undefined);
    const running = rejection(ai.run(ask()));
    ai.setEnabled(false);
    expect(await running).toMatchObject({ code: "cancelled" });
    expect(changes).toBe(1);
    expect(ai.state()).not.toBe(before);
  });
});
