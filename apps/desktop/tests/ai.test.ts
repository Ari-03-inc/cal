import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AiCache,
  type AiState,
  type AiStreamEvent,
  CATALOG_TTL_MS,
  type FetchLike,
} from "@cal/ai";
import { createAiService } from "../src/main/ai";
import { writeJsonFile } from "../src/main/ai/files";
import { type AiStore, type AiStored, createAiStore } from "../src/main/ai/store";
import { createVault, type VaultCrypto } from "../src/main/ai/vault";

const KEY = "sk-proj-abcdefghijklmnop72F9";
const OTHER_KEY = "sk-ant-qrstuvwxyz0123456789AAAA";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cal-ai-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Reversible, and nothing like the text it was given.
const flip = (data: Buffer) => Buffer.from(data.map((byte) => byte ^ 0x5a));
const crypto: VaultCrypto = {
  available: () => true,
  encrypt: (text) => flip(Buffer.from(text)),
  decrypt: (data) => flip(data).toString(),
};
const vaultFile = () => join(dir, "ai-vault.json");
const stateFile = () => join(dir, "ai-state.json");
const mode = (file: string) => statSync(file).mode & 0o777;
// Everything written to disk, as one text.
const disk = () =>
  readdirSync(dir)
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n");
const rejection = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => {
      throw new Error("Expected a rejection");
    },
    (error: unknown) => error,
  );

describe("the vault", () => {
  test("keeps secrets encrypted, across launches, in a private file", () => {
    const vault = createVault(vaultFile(), crypto);
    expect(vault.get("a")).toBeUndefined();
    vault.set("a", KEY);
    vault.set("b", OTHER_KEY);
    expect(createVault(vaultFile(), crypto).get("a")).toBe(KEY);
    expect(mode(vaultFile())).toBe(0o600);
    expect(disk()).not.toContain(KEY);
    // Nothing is left of the temporary file.
    expect(readdirSync(dir)).toEqual(["ai-vault.json"]);
    vault.delete("a");
    expect(vault.get("a")).toBeUndefined();
    expect(vault.get("b")).toBe(OTHER_KEY);
    vault.clear();
    expect(readdirSync(dir)).toEqual([]);
  });

  test("tightens a file that others could read", () => {
    writeFileSync(vaultFile(), "{}", { mode: 0o644 });
    createVault(vaultFile(), crypto).set("a", KEY);
    expect(mode(vaultFile())).toBe(0o600);
  });

  test("without encryption it stores and reads nothing, but can still forget", () => {
    createVault(vaultFile(), crypto).set("a", KEY);
    const before = disk();
    const broken = () => {
      throw new Error("Keychain is locked");
    };
    for (const unavailable of [
      { ...crypto, available: () => false },
      { available: broken, encrypt: broken, decrypt: broken },
    ]) {
      const vault = createVault(vaultFile(), unavailable);
      expect(vault.available()).toBe(false);
      expect(() => vault.set("b", OTHER_KEY)).toThrow(
        expect.objectContaining({ code: "vault_unavailable" }),
      );
      expect(() => vault.get("a")).toThrow(expect.objectContaining({ code: "vault_unavailable" }));
      expect(disk()).toBe(before);
    }
    createVault(vaultFile(), { ...crypto, available: () => false }).delete("a");
    expect(createVault(vaultFile(), crypto).get("a")).toBeUndefined();
  });

  test("a file it can't read is never written over, and only `clear` gets past it", () => {
    const refused = expect.objectContaining({ code: "vault_unavailable" });
    const damaged = ["", "{oops-secret", "null", "[]", '"text"', '{"a":3}'];
    for (const contents of damaged) {
      writeFileSync(vaultFile(), contents);
      const vault = createVault(vaultFile(), crypto);
      expect(() => vault.get("a")).toThrow(refused);
      expect(() => vault.set("b", OTHER_KEY)).toThrow(refused);
      expect(() => vault.delete("a")).toThrow(refused);
      expect(readFileSync(vaultFile(), "utf8")).toBe(contents);
      vault.clear();
      expect(readdirSync(dir)).toEqual([]);
      vault.set("b", OTHER_KEY);
      expect(vault.get("b")).toBe(OTHER_KEY);
    }
  });

  test("and is itself again once the file can be read", () => {
    const vault = createVault(vaultFile(), crypto);
    vault.set("a", KEY);
    chmodSync(vaultFile(), 0o000);
    const refused = expect.objectContaining({ code: "vault_unavailable" });
    expect(() => vault.get("a")).toThrow(refused);
    expect(() => vault.set("b", OTHER_KEY)).toThrow(refused);
    expect(() => vault.delete("a")).toThrow(refused);
    chmodSync(vaultFile(), 0o600);
    expect(vault.get("a")).toBe(KEY);
    expect(vault.get("b")).toBeUndefined();
  });

  test("a failing encryption doesn't quote the secret", () => {
    const vault = createVault(vaultFile(), {
      ...crypto,
      encrypt: (text) => {
        throw new Error(`Couldn't encrypt ${text}`);
      },
    });
    let thrown: unknown;
    try {
      vault.set("a", "plain-secret");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "vault_unavailable" });
    expect(Bun.inspect(thrown)).not.toContain("plain-secret");
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("writing a file", () => {
  test("never goes through a temporary file someone else could have made", () => {
    const planted = join(dir, `ai-state.json.${process.pid}.tmp`);
    writeFileSync(planted, "planted", { mode: 0o644 });
    writeJsonFile(stateFile(), { a: 1 });
    expect(readFileSync(stateFile(), "utf8")).toBe('{"a":1}');
    expect(mode(stateFile())).toBe(0o600);
    expect(readFileSync(planted, "utf8")).toBe("planted");
  });

  test("leaves no temporary file when it fails", () => {
    // A folder can't be replaced by a file.
    mkdirSync(stateFile());
    expect(() => writeJsonFile(stateFile(), {})).toThrow();
    expect(readdirSync(dir)).toEqual(["ai-state.json"]);
  });
});

describe("the store", () => {
  const OFF = { includeEventTitles: false, includeEventNotes: false, shareAvailability: false };

  test("starts with everything off, and a damaged file starts over", () => {
    for (const saved of [undefined, "{oops", "null", '{"preferences":3,"connections":{}}']) {
      if (saved !== undefined) writeFileSync(stateFile(), saved);
      const { preferences, connections, cache } = createAiStore(stateFile()).get();
      expect(preferences).toEqual({ enabled: false, defaults: {}, favorites: [], privacy: OFF });
      expect(connections).toEqual([]);
      expect(cache.models).toEqual({});
    }
  });

  test("keeps changes across launches, in a private file", () => {
    const store = createAiStore(stateFile());
    store.update({ preferences: { ...store.get().preferences, enabled: true } });
    expect(createAiStore(stateFile()).get()).toEqual(store.get());
    expect(mode(stateFile())).toBe(0o600);
  });

  test("a save that fails changes nothing", () => {
    const store = createAiStore(join(dir, "missing", "ai-state.json"));
    const before = store.get();
    expect(() => store.update({ connections: [] })).toThrow();
    expect(store.get()).toBe(before);
  });
});

describe("the service", () => {
  const MODELS = ["gpt-6.3-astra", "gpt-6-luna"];
  const listing = (ids: readonly string[] = MODELS) =>
    Response.json({ data: ids.map((id) => ({ id })) });
  const answer = (text: string) =>
    Response.json({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text }] }],
    });
  // An answer that never comes, but notices being stopped.
  const hang: FetchLike = (_url, init) =>
    new Promise((_resolve, reject) =>
      init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
    );

  function setup(options: { crypto?: VaultCrypto; store?: () => AiStore } = {}) {
    const world = {
      now: 1_000_000_000,
      list: (async () => listing()) as FetchLike,
      complete: (async () => answer("Hello")) as FetchLike,
      sent: [] as { url: string; init: RequestInit }[],
      states: [] as AiState[],
    };
    const launch = () =>
      createAiService({
        vault: createVault(vaultFile(), options.crypto ?? crypto),
        store: options.store?.() ?? createAiStore(stateFile()),
        onChange: (state) => world.states.push(state),
        now: () => world.now,
        fetch: (url, init) => {
          world.sent.push({ url, init });
          return (url.includes("/models") ? world.list : world.complete)(url, init);
        },
      });
    return { world, launch, ai: launch() };
  }
  const connect = (ai: ReturnType<typeof setup>["ai"], apiKey = KEY) =>
    ai.connectApiKey({ provider: "openai", apiKey });
  const ask = (requestId: string, extra = {}) => ({
    requestId,
    role: "fast" as const,
    system: "",
    prompt: "Hi",
    ...extra,
  });

  // Lists that answer when told to, in the order they were asked for.
  function heldLists(world: ReturnType<typeof setup>["world"]) {
    const answers: ((response: Response) => void)[] = [];
    world.list = () => new Promise((resolve) => answers.push(resolve));
    return answers;
  }

  test("connects a key by listing its models, and never shows it", async () => {
    const { ai, world, launch } = setup();
    const connected = await connect(ai, `  ${KEY}\n`);
    expect(connected).toMatchObject({
      provider: "openai",
      authKind: "api_key",
      label: "OpenAI",
      keyHint: "…72F9",
      status: "ready",
      modelCount: 2,
      lastRefreshedAt: world.now,
    });
    // One free request, and nothing billed.
    expect(world.sent.map(({ url, init }) => [url, init.method])).toEqual([
      ["https://api.openai.com/v1/models", "GET"],
    ]);
    expect(ai.state().models.map((each) => each.modelId)).toEqual(MODELS);
    expect(world.states.at(-1)).toEqual(ai.state());
    expect(JSON.stringify([ai.state(), connected, world.states]) + disk()).not.toContain(KEY);
    expect(launch().state()).toEqual(ai.state());
  });

  test("a refused key leaves nothing behind and isn't quoted", async () => {
    const { ai, world } = setup();
    world.list = async () =>
      Response.json({ error: { message: `Incorrect API key provided: ${KEY}` } }, { status: 401 });
    const error = await rejection(connect(ai));
    expect(error).toMatchObject({ code: "auth_invalid" });
    expect(Bun.inspect(error)).not.toContain(KEY);
    expect(ai.state().connections).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("won't send a key it couldn't keep, or one no header can hold", async () => {
    const { ai, world } = setup({ crypto: { ...crypto, available: () => false } });
    expect(ai.state().vaultAvailable).toBe(false);
    expect(await rejection(connect(ai))).toMatchObject({ code: "vault_unavailable" });
    expect(await rejection(connect(ai, "sk-a\nb"))).toMatchObject({ code: "auth_invalid" });
    expect(await rejection(connect(ai, " "))).toMatchObject({ code: "auth_invalid" });
    expect(world.sent).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("the same key again updates its connection; another key adds one", async () => {
    const { ai } = setup();
    const first = await connect(ai);
    const again = await ai.connectApiKey({ provider: "openai", apiKey: KEY, label: "Work" });
    expect(again).toMatchObject({ id: first.id, label: "Work" });
    await connect(ai, `${KEY}x`);
    expect(ai.state().connections).toHaveLength(2);
    expect(ai.state().models).toHaveLength(4);
  });

  test("the first account turns AI on; later ones and the same one again leave it alone", async () => {
    const { ai, world, launch } = setup();
    world.list = async () => new Response(null, { status: 401 });
    await rejection(connect(ai));
    expect(ai.state().enabled).toBe(false);
    world.list = async () => listing();
    const { id } = await connect(ai);
    expect([ai.state().enabled, launch().state().enabled]).toEqual([true, true]);
    ai.setEnabled(false);
    await connect(ai);
    const other = await connect(ai, OTHER_KEY);
    expect(ai.state().connections).toHaveLength(2);
    expect(ai.state().enabled).toBe(false);
    // With none left, the next one is the first again.
    await ai.disconnect(id);
    await ai.disconnect(other.id);
    expect(ai.state().enabled).toBe(false);
    await connect(ai);
    expect(ai.state().enabled).toBe(true);
  });

  test("a second account started with AI off leaves it off, though the first is gone", async () => {
    const { ai, world, launch } = setup();
    const { id } = await connect(ai);
    ai.setEnabled(false);
    const [answers, adding] = [heldLists(world), connect(ai, OTHER_KEY)];
    await ai.disconnect(id);
    answers[0]?.(listing());
    const added = await adding;
    for (const service of [ai, launch()])
      expect(service.state()).toMatchObject({ enabled: false, connections: [{ id: added.id }] });
  });

  test("nor does a first account undo AI being turned off meanwhile", async () => {
    const { ai, world } = setup();
    const [answers, adding] = [heldLists(world), connect(ai)];
    ai.setEnabled(false);
    answers[0]?.(listing());
    await adding;
    expect(ai.state().connections).toHaveLength(1);
    expect(ai.state().enabled).toBe(false);
  });

  test("without an account AI is off, whatever the switch was left at", async () => {
    const { ai, world, launch } = setup();
    ai.setEnabled(true);
    expect([ai.state().enabled, launch().state().enabled]).toEqual([false, false]);
    const { id } = await connect(ai);
    expect(ai.state().enabled).toBe(true);
    expect((await ai.disconnect(id)).enabled).toBe(false);
    expect(world.states.at(-1)?.enabled).toBe(false);
    await connect(ai);
    expect(ai.state().enabled).toBe(true);
    expect((await ai.clearAllConnections()).enabled).toBe(false);
    expect(launch().state().enabled).toBe(false);
  });

  test("disconnecting removes the key, models and favorites, and stops its requests", async () => {
    const { ai, world, launch } = setup();
    const { id } = await connect(ai);
    const kept = await connect(ai, OTHER_KEY);
    const model = { connectionId: id, modelId: "gpt-6-luna" };
    const keptModel = { connectionId: kept.id, modelId: "gpt-6-luna" };
    ai.setEnabled(true);
    ai.setDefaultModel("fast", model, "low");
    ai.setDefaultModel("smart", keptModel);
    ai.toggleFavorite(model);
    ai.toggleFavorite(keptModel);
    world.complete = hang;
    const running = rejection(ai.run(ask("r")));
    const state = await ai.disconnect(id);
    expect(await running).toMatchObject({ code: "cancelled" });
    expect(state.connections.map((each) => each.id)).toEqual([kept.id]);
    expect(state.models.every((each) => each.connectionId === kept.id)).toBe(true);
    expect(state.preferences).toMatchObject({
      // Kept, so the role waits for a new choice instead of using another account.
      defaults: { fast: { model }, smart: { model: keptModel } },
      favorites: [keptModel],
    });
    expect(createVault(vaultFile(), crypto).get(id)).toBeUndefined();
    expect(createVault(vaultFile(), crypto).get(kept.id)).toContain(OTHER_KEY);
    expect(launch().state()).toEqual(state);
  });

  const hosts = (world: ReturnType<typeof setup>["world"], from = 0) =>
    world.sent.slice(from).map(({ url }) => new URL(url).host);

  test("a role whose connection is gone never bills another one", async () => {
    const { ai, world, launch } = setup();
    const { id } = await connect(ai);
    world.list = async () => Response.json({ has_more: false, data: [{ id: "claude-opus-5-6" }] });
    const claude = await ai.connectApiKey({ provider: "anthropic", apiKey: OTHER_KEY });
    const opus = { connectionId: claude.id, modelId: "claude-opus-5-6" };
    ai.setEnabled(true);
    // Two accounts and no choice between them.
    expect(await rejection(ai.run(ask("a")))).toMatchObject({
      code: "model_not_found",
      message: "Choose a model in Settings > AI.",
    });
    ai.setDefaultModel("fast", { connectionId: id, modelId: "gpt-6-luna" });
    ai.toggleFavorite(opus);
    await ai.disconnect(id);
    const sent = world.sent.length;
    for (const service of [ai, launch()]) {
      const error = await rejection(service.run(ask("b")));
      expect(error).toMatchObject({
        code: "model_not_found",
        message: "Selected model's connection was disconnected. Choose another model in Settings.",
      });
    }
    expect(world.sent).toHaveLength(sent);
    world.complete = async () =>
      Response.json({ content: [{ type: "text", text: "Hi" }], stop_reason: "end_turn" });
    ai.setDefaultModel("fast", opus);
    expect((await ai.run(ask("c"))).model).toEqual(opus);
  });

  // The model as xAI would list it, in an OpenAI connection's cache.
  const planted = (cache: AiCache, id: string): AiCache => ({
    ...cache,
    models: {
      [id]: (cache.models[id] ?? []).map((model) => ({
        ...model,
        provider: "xai",
        modelId: "grok-4.7",
      })),
    },
  });

  test("a cached model of another provider never gets the key", async () => {
    let real: AiStore | undefined;
    let tampered = "";
    const { ai, world } = setup({
      store: () => {
        const store = createAiStore(stateFile());
        real = store;
        return {
          ...store,
          get: () => {
            const stored = store.get();
            return tampered ? { ...stored, cache: planted(stored.cache, tampered) } : stored;
          },
        };
      },
    });
    const { id } = await connect(ai);
    ai.setEnabled(true);
    tampered = id;
    expect(ai.state().models.map((each) => each.provider)).toEqual(["xai", "xai"]);
    const sent = world.sent.length;
    world.list = async () => listing(["gpt-7-nova"]);
    const model = { connectionId: id, modelId: "grok-4.7" };
    expect(await rejection(ai.run(ask("r", { model })))).toMatchObject({ code: "model_not_found" });
    await Bun.sleep(5);
    // Nothing for xAI, and OpenAI's list is fetched again.
    expect(hosts(world, sent)).toEqual(["api.openai.com"]);
    expect(world.sent.at(-1)?.url).toEndWith("/models");
    expect(real?.get().cache.models[id]?.map((each) => each.modelId)).toEqual(["gpt-7-nova"]);
  });

  // Changes the state file as another program would.
  const editState = (edit: (stored: AiStored) => Partial<AiStored>) => {
    const stored: AiStored = JSON.parse(readFileSync(stateFile(), "utf8"));
    writeFileSync(stateFile(), JSON.stringify({ ...stored, ...edit(stored) }));
  };

  test("nor does one planted in the state file, which is dropped at launch", async () => {
    const { ai, world, launch } = setup();
    const { id } = await connect(ai);
    ai.setEnabled(true);
    editState(({ cache }) => ({ cache: planted(cache, id) }));
    const again = launch();
    expect(again.state().models).toEqual([]);
    expect(again.state().connections).toMatchObject([{ id, modelCount: 0 }]);
    expect(again.state().connections[0]?.lastRefreshedAt).toBeUndefined();
    const sent = world.sent.length;
    const model = { connectionId: id, modelId: "grok-4.7" };
    expect(await rejection(again.run(ask("r", { model })))).toMatchObject({
      code: "model_not_found",
    });
    await again.refreshModels();
    expect(hosts(world, sent)).toEqual(["api.openai.com"]);
    expect(again.state().models.map((each) => each.modelId)).toEqual(MODELS);
  });

  test("a connection edited to another provider can't use its key", async () => {
    const { ai, world, launch } = setup();
    const { id } = await connect(ai);
    ai.setEnabled(true);
    editState(({ connections, cache }) => ({
      connections: connections.map((each) => ({ ...each, provider: "xai" })),
      cache: planted(cache, id),
    }));
    const again = launch();
    expect(again.state().models).toHaveLength(2);
    const sent = world.sent.length;
    expect(await rejection(again.run(ask("r")))).toMatchObject({ code: "auth_invalid" });
    await again.refreshModels(id, { force: true });
    expect(world.sent).toHaveLength(sent);
    expect(again.state().connections[0]?.status).toBe("error");
  });

  test("a cache from another version of Cal is fetched again at launch", async () => {
    const lost: ((cache: AiCache, id: string) => unknown)[] = [
      (cache) => ({ ...cache, compatibility: cache.compatibility - 1 }),
      (cache) => ({ ...cache, version: cache.version - 1 }),
      (cache) => ({ ...cache, models: {} }),
      (cache, id) => ({ ...cache, models: { [id]: "damaged" } }),
      (cache, id) => ({ ...cache, models: { [id]: [{ modelId: 3 }, {}] } }),
    ];
    for (const lose of lost) {
      const { ai, world, launch } = setup();
      const { id } = await connect(ai);
      ai.setEnabled(true);
      editState(({ cache }) => ({ cache: lose(cache, id) as AiCache }));
      const again = launch();
      expect(again.state().models).toEqual([]);
      expect(again.state().connections[0]?.modelCount).toBe(0);
      expect(again.state().connections[0]?.lastRefreshedAt).toBeUndefined();
      const sent = world.sent.length;
      // What the app does at startup.
      const { models, connections } = await again.refreshModels();
      expect(world.sent).toHaveLength(sent + 1);
      expect(models).toHaveLength(2);
      expect(connections[0]).toMatchObject({ modelCount: 2, lastRefreshedAt: world.now });
      await again.disconnect(id);
    }
  });

  test("models lost from a list are fetched again, and an empty list isn't lost", async () => {
    const { ai, world, launch } = setup();
    const { id } = await connect(ai);
    ai.setEnabled(true);
    editState(({ cache }) => ({
      cache: { ...cache, models: { [id]: (cache.models[id] ?? []).slice(1) } },
    }));
    const [partial] = launch().state().connections;
    expect(partial?.modelCount).toBe(1);
    expect(partial?.lastRefreshedAt).toBeUndefined();

    world.list = async () => listing([]);
    await ai.refreshModels(id, { force: true });
    const again = launch();
    expect(again.state()).toEqual(ai.state());
    const sent = world.sent.length;
    await again.refreshModels();
    expect(world.sent).toHaveLength(sent);

    // Even when modelCount is 0, a damaged `[null]` cache entry invalidates freshness.
    editState(({ cache }) => ({
      cache: { ...cache, models: { [id]: [null] } } as unknown as AiCache,
    }));
    const damagedEmpty = launch();
    expect(damagedEmpty.state().connections[0]?.lastRefreshedAt).toBeUndefined();
    expect(damagedEmpty.state().connections[0]?.modelCount).toBe(0);

    // A connection id colliding with Object.prototype never crashes startup reconciliation.
    editState(({ connections, cache }) => ({
      connections: connections.map((c) => ({ ...c, id: "constructor" })),
      cache: { ...cache, models: {} },
    }));
    const protoSafe = launch();
    expect(protoSafe.state().connections[0]).toMatchObject({
      id: "constructor",
      modelCount: 0,
    });
    expect(protoSafe.state().connections[0]?.lastRefreshedAt).toBeUndefined();
  });

  test("a label with a key in it is refused before anything is sent", async () => {
    const { ai, world } = setup();
    for (const label of [KEY, `Work ${KEY} `, KEY.toUpperCase(), OTHER_KEY, "AIzaSyA1234567890abc"])
      expect(
        await rejection(ai.connectApiKey({ provider: "openai", apiKey: KEY, label })),
      ).toMatchObject({
        code: "provider_error",
        message: "Label cannot contain an API key.",
      });
    // Not shaped like any key Cal knows, but the one being connected.
    const odd = "Zq9.unusual.key.shape";
    expect(
      await rejection(
        ai.connectApiKey({ provider: "openai", apiKey: ` ${odd} `, label: `My ${odd}` }),
      ),
    ).toMatchObject({ message: "Label cannot contain an API key." });
    expect(world.sent).toEqual([]);
    expect(world.states).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);
  });

  test("a provider that repeats the key doesn't get it stored or shown", async () => {
    const { ai, world } = setup();
    world.list = async () =>
      Response.json({
        models: [
          { name: "models/gemini-4-neon", displayName: `Neon ${KEY}`, description: `For ${KEY}` },
          { name: `models/gemini-${KEY}` },
        ].map((each) => ({ ...each, supportedGenerationMethods: ["generateContent"] })),
      });
    const connected = await ai.connectApiKey({ provider: "gemini", apiKey: KEY });
    const check = () => {
      expect(ai.state().models).toMatchObject([
        { modelId: "gemini-4-neon", displayName: "Gemini 4 Neon" },
      ]);
      expect(ai.state().connections[0]?.modelCount).toBe(1);
      expect(JSON.stringify([ai.state(), connected, world.states]) + disk()).not.toContain(KEY);
    };
    check();
    await ai.refreshModels(connected.id, { force: true });
    check();
  });

  test("an answer that isn't a list, or only part of one, keeps the models", async () => {
    const { ai, world } = setup();
    world.list = async () => Response.json({ data: [{ id: "claude-opus-5-6" }] });
    const { id, lastRefreshedAt } = await ai.connectApiKey({
      provider: "anthropic",
      apiKey: OTHER_KEY,
    });
    let page = 0;
    const lists: FetchLike[] = [
      async () => Response.json({}),
      // Round in circles, then without end.
      async () => Response.json({ has_more: true, last_id: "a", data: [{ id: "a" }] }),
      async () => Response.json({ has_more: true, last_id: `p${page++}`, data: [{ id: "a" }] }),
    ];
    world.now += 1000;
    for (const each of lists) {
      world.list = each;
      const { models, connections } = await ai.refreshModels(id, { force: true });
      expect(models.map((model) => model.modelId)).toEqual(["claude-opus-5-6"]);
      expect(connections).toMatchObject([
        { modelCount: 1, lastRefreshedAt, lastError: { code: "provider_error" } },
      ]);
    }
    expect(page).toBe(50);
  });

  test("with a vault it can't read, nothing is sent, changed or lost", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    ai.setEnabled(true);
    const before = ai.state();
    const sent = world.sent.length;
    writeFileSync(vaultFile(), "{oops");
    const refused = { code: "vault_unavailable" };
    expect(await rejection(connect(ai, OTHER_KEY))).toMatchObject(refused);
    expect(await rejection(ai.run(ask("r")))).toMatchObject(refused);
    // Saying it is gone while its key is still there would be wrong.
    expect(await rejection(ai.disconnect(id))).toMatchObject(refused);
    expect(ai.state()).toEqual(before);
    expect(world.sent).toHaveLength(sent);
    expect(readFileSync(vaultFile(), "utf8")).toBe("{oops");
    expect((await ai.clearAllConnections()).connections).toEqual([]);
    expect(readdirSync(dir)).toEqual(["ai-state.json"]);
  });

  test("a refresh that finishes after disconnecting brings nothing back", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    let finish = (_: Response) => {};
    world.list = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const refresh = ai.refreshModels(id, { force: true });
    expect(ai.state().refreshing).toEqual([id]);
    await ai.disconnect(id);
    finish(listing(["gpt-7"]));
    expect(await refresh).toMatchObject({ connections: [], models: [], refreshing: [] });
  });

  test("refreshes lists 6 hours old, only while AI is on unless asked", async () => {
    const { ai, world } = setup();
    await connect(ai);
    ai.setEnabled(false);
    const requests = () => world.sent.length;
    world.now += CATALOG_TTL_MS;
    await ai.refreshModels();
    expect(requests()).toBe(1);
    ai.setEnabled(true);
    world.list = async () => listing(["gpt-7-nova"]);
    await ai.refreshModels();
    expect(requests()).toBe(2);
    expect(ai.state().models.map((each) => each.modelId)).toEqual(["gpt-7-nova"]);
    await ai.refreshModels();
    expect(requests()).toBe(2);
    await ai.refreshModels(undefined, { force: true });
    expect(requests()).toBe(3);
  });

  test("a failed refresh keeps the models and says why", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    world.list = async () => {
      throw new Error("offline");
    };
    const offline = await ai.refreshModels(id, { force: true });
    expect(offline.models).toHaveLength(2);
    expect(offline.connections[0]).toMatchObject({
      status: "ready",
      lastError: { code: "network" },
    });
    world.list = async () => Response.json({}, { status: 401 });
    const refused = await ai.refreshModels(id, { force: true });
    expect(refused.models).toHaveLength(2);
    expect(refused.connections[0]?.status).toBe("error");
    world.list = async () => listing();
    const [back] = (await ai.refreshModels(id, { force: true })).connections;
    expect(back?.status).toBe("ready");
    expect(back?.lastError).toBeUndefined();
  });

  test("runs nothing until AI is on and a model is there", async () => {
    const { ai, world } = setup();
    expect(await rejection(ai.run(ask("a")))).toMatchObject({ code: "disabled" });
    ai.setEnabled(true);
    expect(await rejection(ai.run(ask("b")))).toMatchObject({ code: "model_not_found" });
    expect(world.sent).toEqual([]);
  });

  test("streams an answer from the role's model", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    ai.setEnabled(true);
    ai.setDefaultModel("fast", { connectionId: id, modelId: "gpt-6-luna" }, "low");
    const events = [
      { type: "response.output_text.delta", delta: "Hel" },
      { type: "response.output_text.delta", delta: "lo" },
      { type: "response.completed", response: { status: "completed" } },
    ];
    world.complete = async () =>
      new Response(events.map((each) => `data: ${JSON.stringify(each)}\n\n`).join(""));
    const heard: AiStreamEvent[] = [];
    const result = await ai.run(ask("r", { stream: true }), (event) => heard.push(event));
    expect(result).toEqual({ text: "Hello", model: { connectionId: id, modelId: "gpt-6-luna" } });
    expect(heard).toEqual([
      { requestId: "r", kind: "delta", text: "Hel" },
      { requestId: "r", kind: "delta", text: "lo" },
      { requestId: "r", kind: "done", result },
    ]);
    const { init } = world.sent.at(-1) ?? {};
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: "gpt-6-luna",
      reasoning: { effort: "low" },
    });
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${KEY}`);
  });

  test("cancelling, turning AI off and quitting stop a request", async () => {
    const { ai, world } = setup();
    await connect(ai);
    ai.setEnabled(true);
    world.complete = hang;
    for (const stop of [
      () => ai.cancel("r"),
      () => {
        ai.setEnabled(false);
        ai.setEnabled(true);
      },
      () => ai.dispose(),
    ]) {
      const heard: AiStreamEvent[] = [];
      const running = rejection(ai.run(ask("r"), (event) => heard.push(event)));
      stop();
      expect(await running).toMatchObject({ code: "cancelled" });
      expect(heard).toMatchObject([{ kind: "error", error: { code: "cancelled" } }]);
    }
    expect(await rejection(ai.run(ask("late")))).toMatchObject({ code: "cancelled" });
  });

  test("a request id in use is refused without disturbing the first", async () => {
    const { ai, world } = setup();
    await connect(ai);
    ai.setEnabled(true);
    world.complete = hang;
    const first = rejection(ai.run(ask("r")));
    const heard: AiStreamEvent[] = [];
    expect(await rejection(ai.run(ask("r"), (event) => heard.push(event)))).toMatchObject({
      message: "This request is already running.",
    });
    expect(heard).toEqual([]);
    ai.cancel("r");
    expect(await first).toMatchObject({ code: "cancelled" });
  });

  test("a model the provider no longer has refreshes the list", async () => {
    const { ai, world } = setup();
    await connect(ai);
    ai.setEnabled(true);
    world.list = async () => listing(["gpt-7-nova"]);
    world.complete = async () => Response.json({ error: {} }, { status: 404 });
    expect(await rejection(ai.run(ask("r")))).toMatchObject({ code: "model_not_found" });
    await Bun.sleep(5);
    expect(ai.state().models.map((each) => each.modelId)).toEqual(["gpt-7-nova"]);
  });

  test("a key refused in use marks the connection, until it works again", async () => {
    const { ai, world } = setup();
    await connect(ai);
    ai.setEnabled(true);
    world.complete = async () =>
      Response.json({ error: { message: `Bad key ${KEY}` } }, { status: 401 });
    expect(Bun.inspect(await rejection(ai.run(ask("a"))))).not.toContain(KEY);
    expect(ai.state().connections[0]?.status).toBe("error");
    expect(JSON.stringify(ai.state()) + disk()).not.toContain(KEY);
    world.complete = async () => answer("ok");
    await ai.run(ask("b"));
    expect(ai.state().connections[0]?.status).toBe("ready");
  });

  test("clearing the cache keeps connections and choices", async () => {
    const { ai } = setup();
    const { id } = await connect(ai);
    const model = { connectionId: id, modelId: "gpt-6-luna" };
    ai.setDefaultModel("smart", model);
    const state = ai.clearCache();
    expect(state.models).toEqual([]);
    expect(state.connections).toMatchObject([{ id, modelCount: 0 }]);
    expect(state.connections[0]?.lastRefreshedAt).toBeUndefined();
    expect(state.preferences.defaults.smart).toEqual({ model });
  });

  test("removing every connection removes every key, even one being connected", async () => {
    const { ai, world } = setup();
    await connect(ai);
    ai.setPrivacy({ includeEventTitles: true });
    world.list = hang;
    const connecting = rejection(connect(ai, OTHER_KEY));
    const state = await ai.clearAllConnections();
    expect(await connecting).toMatchObject({ code: "cancelled" });
    expect(state).toMatchObject({ connections: [], models: [] });
    expect(state.preferences).toMatchObject({
      defaults: {},
      favorites: [],
      privacy: { includeEventTitles: true, includeEventNotes: false },
    });
    expect(readdirSync(dir)).toEqual(["ai-state.json"]);
  });

  test("connecting one key twice at once makes one connection", async () => {
    const { ai, world } = setup();
    const lists = heldLists(world);
    const both = Promise.all([
      connect(ai),
      ai.connectApiKey({ provider: "openai", apiKey: KEY, label: "Work" }),
    ]);
    for (const finish of lists) finish(listing());
    const [first, second] = await both;
    expect(second).toMatchObject({ id: first.id, label: "Work" });
    expect(ai.state().connections).toHaveLength(1);
    expect(ai.state().models.map((each) => each.connectionId)).toEqual([first.id, first.id]);
    expect(Object.keys(JSON.parse(readFileSync(vaultFile(), "utf8")))).toEqual([first.id]);
  });

  test("disconnecting while the key is being connected again keeps it gone", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    const lists = heldLists(world);
    const again = rejection(connect(ai));
    await ai.disconnect(id);
    lists[0]?.(listing());
    expect(await again).toMatchObject({ code: "cancelled" });
    expect(ai.state()).toMatchObject({ connections: [], models: [] });
    expect(createVault(vaultFile(), crypto).get(id)).toBeUndefined();
  });

  test("and so does disconnecting between two first connects of one key", async () => {
    const { ai, world } = setup();
    const lists = heldLists(world);
    const first = connect(ai);
    const second = rejection(connect(ai));
    lists[0]?.(listing());
    await ai.disconnect((await first).id);
    lists[1]?.(listing());
    expect(await second).toMatchObject({ code: "cancelled" });
    expect(ai.state().connections).toEqual([]);
  });

  test("disconnecting leaves another key's connect alone", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    const lists = heldLists(world);
    const other = connect(ai, OTHER_KEY);
    await ai.disconnect(id);
    lists[0]?.(listing());
    expect(ai.state().connections).toEqual([]);
    expect((await other).status).toBe("ready");
  });

  test("connecting a key again ends its refresh and its wait", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    world.list = async () => Response.json({}, { status: 429, headers: { "retry-after": "60" } });
    await ai.refreshModels(id, { force: true });
    world.list = async () => listing();
    await connect(ai);
    let sent = world.sent.length;
    await ai.refreshModels(id, { force: true });
    expect(world.sent.length).toBe(++sent);

    const lists = heldLists(world);
    const refresh = ai.refreshModels(id, { force: true });
    world.list = async () => listing(["gpt-7-nova"]);
    await connect(ai);
    expect(ai.state().refreshing).toEqual([]);
    lists[0]?.(listing());
    await refresh;
    expect(ai.state().models.map((each) => each.modelId)).toEqual(["gpt-7-nova"]);
    expect(ai.state().connections).toMatchObject([{ status: "ready" }]);
  });

  test("a damaged or missing key fails a request and marks the connection", async () => {
    const secrets = [undefined, "{oops-secret", "null", "[]", '"text"', '{"apiKey":""}', "{}"];
    for (const secret of secrets) {
      const { ai, world } = setup();
      const { id } = await connect(ai);
      ai.setEnabled(true);
      const vault = createVault(vaultFile(), crypto);
      if (secret === undefined) vault.delete(id);
      else vault.set(id, secret);
      const sent = world.sent.length;
      const heard: AiStreamEvent[] = [];
      const error = await rejection(ai.run(ask("r"), (event) => heard.push(event)));
      expect(error).toMatchObject({ code: "auth_invalid", connectionId: id });
      expect(Bun.inspect(error)).not.toContain("oops-secret");
      expect(heard).toMatchObject([{ kind: "error", error: { code: "auth_invalid" } }]);
      expect(ai.state().connections).toMatchObject([
        { status: "error", lastError: { code: "auth_invalid" } },
      ]);
      expect(world.sent.length).toBe(sent);
      await ai.disconnect(id);
    }
  });

  test("turning AI off stops a refresh", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    ai.setEnabled(true);
    world.list = hang;
    const refresh = ai.refreshModels(id, { force: true });
    expect(ai.setEnabled(false).refreshing).toEqual([]);
    expect(world.sent.at(-1)?.init.signal?.aborted).toBe(true);
    const [after] = (await refresh).connections;
    expect(after?.status).toBe("ready");
    expect(after?.lastError).toBeUndefined();
  });

  test("a refresh with nothing due tells no one", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    ai.setEnabled(true);
    const told = world.states.length;
    expect(await ai.refreshModels()).toEqual(ai.state());
    expect(world.states).toHaveLength(told);
    await ai.refreshModels(id, { force: true });
    expect(world.states.slice(told).map((each) => each.refreshing)).toEqual([[id], []]);
  });

  test("input of the wrong shape changes and sends nothing", async () => {
    const { ai, world } = setup();
    const { id } = await connect(ai);
    ai.setEnabled(true);
    const before = ai.state();
    const [sent, told] = [world.sent.length, world.states.length];
    // What a window could send, whatever the types say.
    const loose = ai as unknown as Record<string, (...args: unknown[]) => unknown>;
    const model = { connectionId: id, modelId: "gpt-6-luna" };
    const key = { provider: "openai", apiKey: KEY };
    const calls: [string, ...unknown[]][] = [
      ["setEnabled", "yes"],
      ["setDefaultModel", "slow", model],
      ["setDefaultModel", "__proto__", null],
      ["setDefaultModel", "fast", undefined],
      ["setDefaultModel", "fast", { ...model, modelId: "" }],
      ["setDefaultModel", "fast", { ...model, connectionId: 3 }],
      ["setDefaultModel", "fast", model, 3],
      ["toggleFavorite", null],
      ["toggleFavorite", { connectionId: id }],
      ["setPrivacy", null],
      ["setPrivacy", { includeEventTitles: "false" }],
      ["setPrivacy", { shareAvailability: null }],
      ["connectApiKey", undefined],
      ["connectApiKey", { ...key, provider: ["openai"] }],
      ["connectApiKey", { ...key, provider: "constructor" }],
      ["connectApiKey", { ...key, apiKey: 3 }],
      ["connectApiKey", { ...key, label: {} }],
      ["disconnect", undefined],
      ["refreshModels", 3],
      ["refreshModels", id, { force: "yes" }],
      ["cancel", {}],
      ["run", undefined],
      ["run", ask("")],
      ["run", ask("r", { role: "slow" })],
      ["run", ask("r", { system: undefined })],
      ["run", ask("r", { prompt: ["Hi"] })],
      ["run", ask("r", { model: { modelId: "gpt-6-luna" } })],
      ["run", ask("r", { effort: 3 })],
      ["run", ask("r", { schema: { name: "reply", schema: [] } })],
      ["run", ask("r", { stream: "yes" })],
    ];
    for (const [method, ...args] of calls) {
      const error = await rejection((async () => loose[method]?.(...args))());
      expect([method, args, error]).toMatchObject([method, args, { code: "provider_error" }]);
    }
    expect(ai.state()).toEqual(before);
    expect(world.sent).toHaveLength(sent);
    expect(world.states).toHaveLength(told);
  });

  test("choices need a connection that exists", () => {
    const { ai } = setup();
    const model = { connectionId: "gone", modelId: "m" };
    const notFound = expect.objectContaining({ code: "model_not_found" });
    expect(() => ai.setDefaultModel("fast", model)).toThrow(notFound);
    expect(() => ai.toggleFavorite(model)).toThrow(notFound);
    expect(ai.setDefaultModel("fast", null).preferences.defaults).toEqual({});
  });
});
