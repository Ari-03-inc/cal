import { describe, expect, test } from "bun:test";
import {
  AiError,
  CATALOG_TTL_MS,
  type CachedCatalog,
  type CatalogModel,
  CatalogRefreshController,
  humanizeModelId,
  inferCapabilities,
  isCatalogStale,
  toCatalog,
  withoutKey,
} from "../src";
import { model } from "./helpers";

describe("inferCapabilities", () => {
  test("believes the provider over the table", () => {
    expect(
      inferCapabilities("anthropic", "claude-opus-5-6", {
        effortLevels: ["low", "ultra"],
        structuredOutputs: false,
        contextWindow: 5,
        maxOutputTokens: 6,
        adaptiveThinking: false,
      }),
    ).toEqual({
      streaming: true,
      structuredOutputs: false,
      effortLevels: ["low", "ultra"],
      contextWindow: 5,
      maxOutputTokens: 6,
      adaptiveThinking: false,
      verified: true,
    });
  });

  test("knows today's families", () => {
    const levels = (provider: Parameters<typeof inferCapabilities>[0], id: string) =>
      inferCapabilities(provider, id).effortLevels.join(" ");
    expect(levels("openai", "gpt-6.3-astra")).toBe("low medium high xhigh max");
    expect(levels("openai", "gpt-5-2025-08-07")).toBe("minimal low medium high");
    expect(levels("openai", "o4-mini")).toBe("low medium high");
    expect(levels("openai", "gpt-4.1")).toBe("");
    expect(levels("anthropic", "claude-sonnet-4-6")).toBe("low medium high max");
    expect(levels("anthropic", "claude-haiku-4-5-20251001")).toBe("");
    expect(levels("gemini", "gemini-3-pro-preview")).toBe("low high");
    expect(levels("gemini", "gemini-2.5-flash")).toBe("");
    expect(levels("xai", "grok-4.7")).toBe("low medium high xhigh");
    expect(inferCapabilities("openai", "gpt-5.4").defaultEffort).toBe("none");
    expect(inferCapabilities("anthropic", "claude-opus-5-6").defaultEffort).toBe("medium");
  });

  test("a brand new model gets cautious defaults, not a neighbour's", () => {
    for (const [provider, id] of [
      ["openai", "gpt-7-nova"],
      ["openai", "gpt-60"],
      ["anthropic", "claude-opus-6"],
      ["gemini", "gemini-5-ultra"],
      ["xai", "grok-5"],
    ] as const)
      expect(inferCapabilities(provider, id)).toEqual({
        streaming: true,
        structuredOutputs: false,
        effortLevels: [],
        verified: false,
      });
  });

  test("a context size alone doesn't make a model verified", () => {
    expect(inferCapabilities("gemini", "gemini-9", { contextWindow: 10 })).toMatchObject({
      contextWindow: 10,
      verified: false,
    });
  });
});

test("toCatalog keeps the order, drops repeats and names models that have no name", () => {
  const source = { connectionId: "c", provider: "openai", authKind: "api_key" } as const;
  const models = toCatalog(source, [
    { id: "b", displayName: "Bee" },
    { id: "gpt-6-luna" },
    { id: "b" },
  ]);
  expect(
    models.map(({ modelId, displayName, sortOrder }) => [modelId, displayName, sortOrder]),
  ).toEqual([
    ["b", "Bee", 0],
    ["gpt-6-luna", "GPT-6 Luna", 1],
  ]);
  expect(humanizeModelId("grok-4.7")).toBe("Grok 4.7");
  expect(humanizeModelId("o4-mini")).toBe("o4 Mini");
});

test("withoutKey leaves nothing that quotes the key", () => {
  const key = "Zq9-unusual.key";
  const clean = model("c", "gpt-6-luna", { description: "Fast" });
  const { capabilities } = clean;
  expect(
    withoutKey(
      [
        clean,
        model("c", "gpt-7-nova", { displayName: `Nova ${key}`, description: `For ${key}` }),
        model("c", `gpt-${key}`),
        model("c", "alias", { resolvedModelId: key }),
        model("c", "levels", { capabilities: { ...capabilities, effortLevels: [key] } }),
        model("c", "level", { capabilities: { ...capabilities, defaultEffort: key } }),
      ],
      key,
    ),
  ).toEqual([clean, model("c", "gpt-7-nova", { displayName: "GPT-7 Nova" })]);
});

test("isCatalogStale: 6 hours, never fetched, or fetched in the future", () => {
  expect(CATALOG_TTL_MS).toBe(6 * 60 * 60 * 1000);
  expect(isCatalogStale(undefined, 0)).toBe(true);
  expect(isCatalogStale(1000, 1000 + CATALOG_TTL_MS - 1)).toBe(false);
  expect(isCatalogStale(1000, 1000 + CATALOG_TTL_MS)).toBe(true);
  expect(isCatalogStale(2000, 1000)).toBe(true);
  expect(isCatalogStale(0, 10, 10)).toBe(true);
});

describe("CatalogRefreshController", () => {
  const OLD = [model("c", "old")];
  const NEW = [model("c", "new")];
  function setup(
    fetchModels: (signal: AbortSignal) => Promise<CatalogModel[]>,
    timeoutMs?: number | ((connectionId: string) => number),
  ) {
    const world = { now: 1_000_000_000, calls: 0, cache: { models: OLD } as CachedCatalog };
    const controller = new CatalogRefreshController({
      now: () => world.now,
      cached: () => world.cache,
      timeoutMs,
      fetchModels: (_id, signal) => {
        world.calls++;
        return fetchModels(signal);
      },
    });
    return { world, controller };
  }

  test("callers share one request per connection", async () => {
    const { world, controller } = setup(async () => NEW);
    const both = [controller.refresh("c"), controller.refresh("c", { force: true })];
    expect(controller.refreshing).toEqual(["c"]);
    const [first, second] = await Promise.all(both);
    expect(first).toEqual({ status: "refreshed", models: NEW, refreshedAt: world.now });
    expect(second).toBe(first);
    expect(world.calls).toBe(1);
    expect(controller.refreshing).toEqual([]);
  });

  test("a fresh list isn't fetched again unless forced", async () => {
    const { world, controller } = setup(async () => NEW);
    world.cache = { models: OLD, lastRefreshedAt: world.now - 1000 };
    expect(await controller.refresh("c")).toEqual({ status: "skipped", models: OLD });
    expect(world.calls).toBe(0);
    expect((await controller.refresh("c", { force: true })).status).toBe("refreshed");
  });

  test("a list that is gone is fetched whatever its age; an empty one is a list", async () => {
    const { world, controller } = setup(async () => NEW);
    world.cache = { models: [], lastRefreshedAt: world.now };
    expect(await controller.refresh("c")).toEqual({ status: "skipped", models: [] });
    world.cache = { models: undefined, lastRefreshedAt: world.now };
    expect(await controller.refresh("c")).toMatchObject({ status: "refreshed", models: NEW });
  });

  test("a failure keeps the old models and waits longer each time", async () => {
    const { world, controller } = setup(async () => {
      throw new AiError("network");
    });
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const outcome = await controller.refresh("c");
      expect(outcome).toMatchObject({ status: "failed", models: OLD });
      if (outcome.status !== "failed") return;
      waits.push(outcome.retryAt - world.now);
      expect((await controller.refresh("c")).status).toBe("skipped");
      world.now = outcome.retryAt;
    }
    expect(waits.slice(0, 3)).toEqual([30_000, 60_000, 120_000]);
    expect(waits.at(-1)).toBe(60 * 60 * 1000);
    expect(world.calls).toBe(9);
  });

  test("force skips Cal's own wait but not the provider's", async () => {
    let error = new AiError("network");
    const { world, controller } = setup(async () => {
      throw error;
    });
    await controller.refresh("c");
    error = new AiError("rate_limited", undefined, { retryAfterMs: 5000 });
    await controller.refresh("c", { force: true });
    expect(world.calls).toBe(2);
    expect(await controller.refresh("c", { force: true })).toEqual({
      status: "skipped",
      models: OLD,
      retryAt: world.now + 5000,
    });
    world.now += 5000;
    await controller.refresh("c", { force: true });
    expect(world.calls).toBe(3);
  });

  test("a success clears the wait", async () => {
    let fail = true;
    const { world, controller } = setup(async () => {
      if (fail) throw new AiError("network");
      return NEW;
    });
    await controller.refresh("c");
    fail = false;
    await controller.refresh("c", { force: true });
    fail = true;
    const outcome = await controller.refresh("c");
    expect(outcome).toMatchObject({ status: "failed", retryAt: world.now + 30_000 });
  });

  test("gives up after the timeout, even on a fetch that ignores its signal", async () => {
    const { controller } = setup(() => new Promise(() => {}), 5);
    const outcome = await controller.refresh("c");
    expect(outcome).toMatchObject({ status: "failed", error: { code: "timeout" } });
  });

  test("the timeout can depend on the connection", async () => {
    const { controller } = setup(
      async () => {
        await Bun.sleep(30);
        return NEW;
      },
      (id) => (id === "slow" ? 5_000 : 5),
    );
    const [slow, quick] = await Promise.all([controller.refresh("slow"), controller.refresh("c")]);
    expect(slow.status).toBe("refreshed");
    expect(quick).toMatchObject({ status: "failed", error: { code: "timeout" } });
  });

  test("cancelling stops the request and leaves no wait behind", async () => {
    let aborted = false;
    const { world, controller } = setup(
      (signal) => new Promise(() => signal.addEventListener("abort", () => (aborted = true))),
    );
    const running = controller.refresh("c");
    controller.cancel("c");
    expect(await running).toMatchObject({ status: "failed", error: { code: "cancelled" } });
    expect(aborted).toBe(true);
    void controller.refresh("c");
    expect(world.calls).toBe(2);
    controller.cancelAll();
  });
});
