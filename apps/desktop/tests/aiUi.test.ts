import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { AiConnectionPublic, AiState, CatalogModel, ModelRef } from "@cal/ai";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import type { Account } from "../src/renderer/src/lib/account";
import type { AiBridge } from "../src/shared/api";
import { MCP_PREFS_OFF, type McpBridge, type McpState, type RemoteGrant } from "../src/shared/mcp";

/*
 * The model picker, the effort picker, Settings > AI and Settings > Connected apps, rendered into a real (happy-dom)
 * page and used like a person would. The renderer reads `window.cal` as it loads, so its
 * modules are imported once the page exists, and the page goes away after this file.
 */

type Renderer = typeof import("./aiUiModules");
let ui: Renderer;
let root: Root;
let host: HTMLElement;

const connection = (over: Partial<AiConnectionPublic> = {}): AiConnectionPublic => ({
  id: "a",
  provider: "openai",
  authKind: "api_key",
  label: "OpenAI",
  keyHint: "…72F9",
  status: "ready",
  lastRefreshedAt: Date.now(),
  modelCount: 2,
  createdAt: 1,
  ...over,
});
const model = (modelId: string, displayName: string, over: Partial<CatalogModel> = {}) => ({
  connectionId: "a",
  modelId,
  provider: "openai" as const,
  authKind: "api_key" as const,
  displayName,
  sortOrder: 0,
  capabilities: {
    streaming: true,
    structuredOutputs: true,
    effortLevels: ["low", "turbo"],
    verified: true,
  },
  ...over,
});
const unverified = { streaming: true, structuredOutputs: false, effortLevels: [], verified: false };
const ALPHA = model("alpha-1", "Alpha");
const BETA = model("beta-1", "Beta", { sortOrder: 1, capabilities: unverified });
const GAMMA = model("gamma-1", "Gamma", {
  connectionId: "b",
  provider: "chatgpt",
  authKind: "chatgpt_plan",
});
const ref = ({ connectionId, modelId }: ModelRef): ModelRef => ({ connectionId, modelId });

const base: AiState = {
  enabled: true,
  connections: [
    connection(),
    connection({
      id: "b",
      provider: "chatgpt",
      authKind: "chatgpt_plan",
      label: "ChatGPT",
      accountLabel: "sam@example.com",
      keyHint: undefined,
      modelCount: 1,
    }),
  ],
  models: [ALPHA, BETA, GAMMA],
  preferences: {
    enabled: true,
    defaults: {},
    favorites: [ref(GAMMA)],
    privacy: { includeEventTitles: false, includeEventNotes: false, shareAvailability: false },
  },
  refreshing: [],
  vaultAvailable: true,
  claudeAgentEnabled: false,
  chatGptOAuthEnabled: true,
};
const off: AiState = {
  ...base,
  enabled: false,
  connections: [],
  models: [],
  preferences: { ...base.preferences, enabled: false, favorites: [] },
};

// The bridge main would provide: it answers with `state` and notes each call.
let state: AiState;
let calls: [string, ...unknown[]][] = [];
let changeListeners = new Set<(state: AiState) => void>();
let refuseKey = false;
// Set to keep a key being checked until it resolves.
let checkingKey: Promise<void> | undefined;
// Set to keep a sign-in waiting for the browser until it settles.
let signingIn: Promise<void> | undefined;
const note =
  <A extends unknown[]>(method: string) =>
  async (...args: A) => {
    calls.push([method, ...args]);
    return state;
  };
const bridge: AiBridge = {
  state: async () => state,
  setEnabled: note("setEnabled"),
  setDefaultModel: note("setDefaultModel"),
  toggleFavorite: note("toggleFavorite"),
  setPrivacy: note("setPrivacy"),
  connectApiKey: async (input) => {
    calls.push(["connectApiKey", input]);
    await checkingKey;
    if (refuseKey) throw { code: "auth_invalid", message: "The provider didn't accept this key." };
    return connection();
  },
  connectChatGpt: async (connectionId) => {
    calls.push(["connectChatGpt", connectionId]);
    await signingIn;
    return connection({ id: "b" });
  },
  connectClaudeAgent: async () => {
    calls.push(["connectClaudeAgent"]);
    return connection({ id: "c" });
  },
  cancelConnect: async () => void calls.push(["cancelConnect"]),
  openSettings: async () => undefined,
  disconnect: note("disconnect"),
  refreshModels: note("refreshModels"),
  clearCache: note("clearCache"),
  clearAllConnections: note("clearAllConnections"),
  run: () => Promise.reject(new Error("Not used")),
  cancel: async () => undefined,
  onChange: (listener) => {
    changeListeners.add(listener);
    return () => changeListeners.delete(listener);
  },
  onEvent: () => () => undefined,
};
const callsTo = (method: string) => calls.filter(([name]) => name === method);

// Local and Remote MCP, for Settings > Connected apps.
const SYNC = { pending: 0, connected: true, needsSignIn: false };
const SIGNED_OUT: Account = { auth: { status: "signedOut" }, sync: SYNC };
const SIGNED_IN: Account = {
  auth: { status: "signedIn", userId: "ana", email: "ana@example.com" },
  sync: SYNC,
};
let mcpState: McpState;
let mcpRefusal: string | undefined;
let grants: RemoteGrant[];
// Set to answer requests for the list by hand.
let listGrants: (() => Promise<RemoteGrant[]>) | undefined;
let mcpListener: ((state: McpState) => void) | undefined;
const mcpBridge: McpBridge = {
  state: async () => mcpState,
  setPrefs: async (patch) => {
    calls.push(["mcp.setPrefs", patch]);
    if (mcpRefusal) throw { code: "failed", message: mcpRefusal };
    const prefs = { ...mcpState.prefs, ...patch };
    mcpState = { ...mcpState, prefs, status: prefs.enabled ? "running" : "stopped" };
    mcpListener?.(mcpState);
    return mcpState;
  },
  installClaudeDesktop: async () => {
    calls.push(["mcp.install"]);
    if (mcpRefusal) throw { code: "bundle_missing", message: mcpRefusal };
  },
  fetchRemoteProposal: async () => null,
  markRemoteProposalFinalized: async () => false,
  claimRemoteProposal: async () => "claimed",
  releaseRemoteProposal: async () => {},
  applyRemoteProposal: async () => ({ ok: true, entry: { label: "", ops: [] } }),
  setShareBusySlots: async (shareBusySlots, accountId) => {
    calls.push(["mcp.setShareBusySlots", shareBusySlots, accountId]);
    if (mcpRefusal) throw { code: "not_saved", message: mcpRefusal };
    mcpState = { ...mcpState, shareBusySlots };
    mcpListener?.(mcpState);
    return mcpState;
  },
  clearBusySlots: async (accountId) => {
    calls.push(["mcp.clearBusySlots", accountId]);
    if (mcpRefusal) throw { code: "account_changed", message: mcpRefusal };
    mcpState = { ...mcpState, shareBusySlots: false };
    mcpListener?.(mcpState);
    return mcpState;
  },
  listOAuthGrants: async (accountId) => {
    calls.push(["mcp.listOAuthGrants", accountId]);
    if (mcpRefusal) throw { code: "offline", message: mcpRefusal };
    return listGrants ? listGrants() : grants;
  },
  revokeOAuthGrant: async (familyId) => {
    calls.push(["mcp.revokeOAuthGrant", familyId]);
    if (mcpRefusal) throw { code: "offline", message: mcpRefusal };
    grants = grants.filter((each) => each.familyId !== familyId);
    return { revoked: true };
  },
  revokeAllOAuthGrants: async (accountId) => {
    calls.push(["mcp.revokeAllOAuthGrants", accountId]);
    const revoked = grants.length;
    grants = [];
    return { revoked };
  },
  onChange: (listener) => {
    mcpListener = listener;
    return () => {
      mcpListener = undefined;
    };
  },
};

beforeAll(async () => {
  GlobalRegistrator.register({ url: "http://localhost/" });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  Object.assign(window, { cal: { platform: "darwin", config: {}, ai: bridge, mcp: mcpBridge } });
  ui = await import("./aiUiModules");
});
afterAll(async () => {
  await GlobalRegistrator.unregister();
});
beforeEach(() => {
  state = base;
  calls = [];
  changeListeners = new Set();
  refuseKey = false;
  checkingKey = undefined;
  signingIn = undefined;
  mcpState = {
    prefs: MCP_PREFS_OFF,
    status: "stopped",
    claudeCodeCommand: "claude mcp add cal -- node '/Cal/cal-mcp.mjs'",
    remote: {
      url: "https://cal.convex.site/mcp",
      command: "claude mcp add --transport http cal 'https://cal.convex.site/mcp'",
    },
    shareBusySlots: false,
    clearingBusySlots: false,
  };
  grants = [];
  listGrants = undefined;
  mcpRefusal = undefined;
  ui.toasts.set({ toast: null });
  host = document.createElement("div");
  document.body.append(host);
  root = ui.createRoot(host);
});
afterEach(async () => {
  await ui.act(async () => root.unmount());
  document.body.replaceChildren();
});

const show = (element: ReactElement) => ui.act(async () => root.render(element));
const all = (selector: string, within: ParentNode = document) => [
  ...within.querySelectorAll<HTMLElement>(selector),
];
const one = (selector: string, within: ParentNode = document) => {
  const [found] = all(selector, within);
  if (!found) throw new Error(`Nothing matches ${selector}`);
  return found;
};
const button = (name: string) => {
  const found = all("button").find(
    (each) => each.getAttribute("aria-label") === name || each.textContent?.trim() === name,
  );
  if (!found) throw new Error(`No button "${name}"`);
  return found;
};
const click = (element: HTMLElement) => ui.act(async () => element.click());
const press = async (key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await ui.act(async () => void (document.activeElement ?? document.body).dispatchEvent(event));
  return event;
};
const type = (selector: string, text: string) =>
  ui.act(async () => {
    const input = one(selector);
    // React only hears of a value set through the element's own setter.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

// The keys that reach the window, where the app's shortcuts listen, while `work` runs.
const windowKeys = async (work: () => Promise<unknown>) => {
  const keys: string[] = [];
  const listener = (event: KeyboardEvent) => keys.push(event.key);
  window.addEventListener("keydown", listener);
  try {
    await work();
  } finally {
    window.removeEventListener("keydown", listener);
  }
  return keys;
};

const options = () => all("[role=option]").map((each) => each.getAttribute("title"));
const highlighted = () => one("[data-highlighted] [role=option]").getAttribute("title");
const SEARCH = "input[aria-label='Search models']";

describe("ModelPicker", () => {
  let picked: CatalogModel[] = [];
  beforeEach(() => {
    picked = [];
  });
  const picker = (over: Partial<Parameters<Renderer["ModelPicker"]>[0]> = {}) =>
    ui.createElement(ui.ModelPicker, {
      state,
      value: undefined,
      label: "Test model",
      onChange: (chosen) => picked.push(chosen),
      ...over,
    });
  const open = async (over: Partial<Parameters<Renderer["ModelPicker"]>[0]> = {}) => {
    await show(picker(over));
    await click(one("[aria-haspopup=listbox]"));
  };

  test("the button says what is chosen, who pays, and when a choice is needed", async () => {
    await show(picker());
    const trigger = one("[aria-haspopup=listbox]");
    expect(trigger.getAttribute("aria-label")).toBe("Test model: Choose model");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    await show(picker({ value: ref(ALPHA) }));
    expect(trigger.getAttribute("aria-label")).toBe("Test model: Alpha, API key");
    await show(picker({ value: ref(GAMMA) }));
    expect(trigger.getAttribute("aria-label")).toBe("Test model: Gamma, Plan");
    await show(picker({ value: { connectionId: "gone", modelId: "alpha-1" } }));
    expect(trigger.textContent).toBe("Reconnect or choose");
    // The connection is there but its list was cleared.
    await show(picker({ value: { connectionId: "a", modelId: "gpt-9-nova" } }));
    expect(trigger.textContent).toContain("GPT-9 Nova");
  });

  test("pins favorites on top, once, above the connections", async () => {
    await open({ value: ref(ALPHA) });
    expect(all("[role=group]").map((each) => each.getAttribute("aria-label"))).toEqual([
      "Favorites",
      "OpenAI",
    ]);
    expect(options()).toEqual(["gamma-1", "alpha-1", "beta-1"]);
    expect(one("[aria-selected=true]").getAttribute("title")).toBe("alpha-1");
    expect(one("[title='beta-1']").textContent).toContain("Unverified");
    expect(one("[title='alpha-1']").textContent).not.toContain("Unverified");
    expect(one("[role=group][aria-label=OpenAI]").textContent).toContain("…72F9API key");
  });

  test("searches names, ids, providers and accounts", async () => {
    await open();
    for (const [query, found] of [
      ["bet", ["beta-1"]],
      ["alpha-1", ["alpha-1"]],
      ["openai", ["alpha-1", "beta-1"]],
      ["sam@example", ["gamma-1"]],
      ["nothing", []],
    ] as const) {
      await type(SEARCH, query);
      expect(options()).toEqual([...found]);
    }
    expect(one("[role=listbox]").textContent).toBe("No matching models");
  });

  test("starring neither picks the row nor submits a form around it", async () => {
    let submits = 0;
    const onSubmit = (event: { preventDefault(): void }) => {
      event.preventDefault();
      submits++;
    };
    await show(ui.createElement("form", { onSubmit }, picker({ contained: true })));
    await click(one("[aria-haspopup=listbox]"));
    await click(button("Favorite Beta"));
    expect(callsTo("toggleFavorite")).toEqual([["toggleFavorite", ref(BETA)]]);
    await press("Enter");
    expect(picked.map(({ modelId }) => modelId)).toEqual(["gamma-1"]);
    expect(submits).toBe(0);
  });

  test("arrow keys move, Enter picks, and both stop at the picker", async () => {
    let outside = 0;
    await show(ui.createElement("div", { onKeyDown: () => outside++ }, picker()));
    const trigger = one("[aria-haspopup=listbox]");
    await click(trigger);
    expect(document.activeElement).toBe(one(SEARCH));
    expect(highlighted()).toBe("gamma-1");
    await press("ArrowUp");
    expect(highlighted()).toBe("gamma-1");
    await press("ArrowDown");
    await press("ArrowDown");
    await press("ArrowDown");
    expect(highlighted()).toBe("beta-1");
    // Choosing a word in an input method isn't choosing a model.
    await press("Enter", { isComposing: true });
    expect(picked).toEqual([]);
    await press("Enter");
    expect(picked).toEqual([BETA]);
    expect(all("[role=listbox]")).toEqual([]);
    expect(document.activeElement).toBe(trigger);
    expect(outside).toBe(0);
  });

  test("Escape closes only the picker and gives focus back", async () => {
    let outside = 0;
    await show(ui.createElement("div", { onKeyDown: () => outside++ }, picker()));
    const trigger = one("[aria-haspopup=listbox]");
    await click(trigger);
    await press("Escape", { isComposing: true });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect((await press("Escape")).defaultPrevented).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    expect(outside).toBe(0);
    expect(picked).toEqual([]);
  });

  test("no key pressed inside reaches the window's shortcuts", async () => {
    for (const contained of [false, true]) {
      await open({ contained });
      const keys = await windowKeys(async () => {
        await press("k", { metaKey: true });
        button("Manage connections").focus();
        await press("t");
        await press("Escape");
      });
      expect(keys).toEqual([]);
    }
    // Closed, they do: the listener works.
    expect(await windowKeys(() => press("t"))).toEqual(["t"]);
  });

  test("a window too small for it gives no negative height", async () => {
    const { innerHeight } = window;
    Object.assign(window, { innerHeight: 6 });
    try {
      await open();
      expect(Number.parseFloat(one("[data-picker]").style.maxHeight)).toBe(0);
    } finally {
      Object.assign(window, { innerHeight });
    }
  });

  test("⌘F goes back to the search field", async () => {
    await open();
    button("Manage connections").focus();
    expect((await press("f", { metaKey: true })).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(one(SEARCH));
  });

  test("closes on a press elsewhere, but not inside", async () => {
    await open();
    const down = (target: HTMLElement) =>
      ui.act(
        async () => void target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })),
      );
    await down(one("[role=listbox]"));
    expect(all("[role=listbox]")).toHaveLength(1);
    await down(document.body);
    expect(all("[role=listbox]")).toHaveLength(0);
  });

  test("floats over the window, or stays in its parent when contained", async () => {
    await open();
    expect(host.querySelector("[data-picker]")).toBeNull();
    expect(one("[data-picker]").parentElement).toBe(document.body);
    await press("Escape");
    await open({ contained: true });
    const panel = one("[data-picker=contained]", host);
    expect(panel.classList.contains("fixed")).toBe(false);
    // As wide as its parent, up to its own width.
    expect(panel.classList.contains("w-full")).toBe(true);
    expect(panel.style.width).toBe("");
    expect(panel.style.maxWidth).toBe("320px");
    expect(panel.style.maxHeight).toBe("380px");
    await press("Escape");
    await open({ contained: true, maxHeight: 200 });
    expect(one("[data-picker=contained]").style.maxHeight).toBe("200px");
  });

  test("gives focus to what it was told to, on a choice and on Escape", async () => {
    const entry = document.createElement("input");
    document.body.append(entry);
    const returnFocusTo = { current: entry };
    for (const key of ["Enter", "Escape"]) {
      await open({ contained: true, returnFocusTo });
      expect(document.activeElement === one(SEARCH)).toBe(true);
      await press(key);
      expect(all("[role=listbox]")).toEqual([]);
      expect(document.activeElement === entry).toBe(true);
    }
    expect(picked).toHaveLength(1);
  });

  test("tells two unlabeled keys of one provider apart", async () => {
    const other = { ...ALPHA, connectionId: "c" };
    const two: AiState = {
      ...base,
      connections: [connection(), connection({ id: "c", keyHint: "…AAAA" })],
      models: [ALPHA, BETA, other],
      preferences: { ...base.preferences, favorites: [ref(ALPHA), ref(other)] },
    };
    await open({ state: two, value: ref(other) });
    const trigger = one("[aria-haspopup=listbox]");
    expect(trigger.getAttribute("aria-label")).toBe("Test model: Alpha, OpenAI …AAAA, API key");
    expect(trigger.textContent).toContain("…AAAA");
    const rows = all("[role=option]", one("[role=group][aria-label=Favorites]"));
    expect(rows.map((row) => row.textContent)).toEqual([
      "AlphaOpenAI …72F9API key",
      "AlphaOpenAI …AAAAAPI key",
    ]);
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "Alpha, OpenAI …72F9, API key, favorited",
      "Alpha, OpenAI …AAAA, API key, favorited",
    ]);
    await click(button("Favorite Alpha, OpenAI …AAAA"));
    expect(callsTo("toggleFavorite")).toEqual([["toggleFavorite", ref(other)]]);
    expect(all("[role=group]").map((each) => each.getAttribute("aria-label"))).toEqual([
      "Favorites",
      "OpenAI …72F9",
    ]);
  });

  test("the keyboard stars the highlighted model without typing in the search", async () => {
    await open({ value: ref(ALPHA) });
    const search = one(SEARCH);
    for (const init of [{ altKey: true }, { metaKey: true }, { ctrlKey: true }])
      expect((await press("s", init)).defaultPrevented).toBe(true);
    // ⌥S on a Mac types "ß".
    expect((await press("ß", { altKey: true, code: "KeyS" })).defaultPrevented).toBe(true);
    expect(callsTo("toggleFavorite")).toEqual(Array(4).fill(["toggleFavorite", ref(ALPHA)]));
    expect(one("[role=status]").textContent).toBe("Alpha added to favorites");
    // Held down, on its own, or as AltGr, it stars nothing.
    await press("s", { metaKey: true, repeat: true });
    expect((await press("s")).defaultPrevented).toBe(false);
    expect((await press("s", { altKey: true, ctrlKey: true })).defaultPrevented).toBe(false);
    expect(callsTo("toggleFavorite")).toHaveLength(4);
    expect(document.activeElement === search).toBe(true);
    expect(picked).toEqual([]);
    expect(search.getAttribute("aria-keyshortcuts")).toBe("Alt+S Meta+S");
    // Starred, the row says so, and the highlight has followed it.
    const starred = { ...base.preferences, favorites: [ref(GAMMA), ref(ALPHA)] };
    await show(picker({ value: ref(ALPHA), state: { ...base, preferences: starred } }));
    expect(highlighted()).toBe("alpha-1");
    expect(one("[title='alpha-1']").getAttribute("aria-label")).toContain(", favorited");
    expect(one("[title='beta-1']").getAttribute("aria-label")).toBe("Beta, Unverified");
  });

  test("refreshes, shows a refresh under way, and leads to Settings", async () => {
    await open();
    await click(button("Refresh models"));
    expect(callsTo("refreshModels")).toEqual([["refreshModels", undefined, { force: true }]]);
    await show(picker({ state: { ...base, refreshing: ["a"] } }));
    expect(button("Refreshing…").hasAttribute("disabled")).toBe(true);
    await click(button("Manage connections"));
    expect(ui.ui.get()).toMatchObject({ overlay: "settings", settingsSection: "ai" });
    expect(all("[role=listbox]")).toEqual([]);
  });

  test("without connections it says where to add one", async () => {
    await open({ state: off });
    expect(one("[role=listbox]").textContent).toBe("Connect an AI provider in Settings");
  });
});

describe("ModelEffort", () => {
  let efforts: (string | undefined)[] = [];
  beforeEach(() => {
    efforts = [];
  });
  const effort = (over: Partial<Parameters<Renderer["ModelEffort"]>[0]> = {}) =>
    ui.createElement(ui.ModelEffort, {
      model: ALPHA,
      value: undefined,
      label: "Effort",
      onChange: (level) => efforts.push(level),
      ...over,
    });

  test("offers Auto and exactly the levels the model lists", async () => {
    await show(effort({ value: "turbo" }));
    expect(one("button").textContent).toBe("Turbo");
    await click(one("button"));
    expect(all("[role=option]").map((each) => each.textContent)).toEqual(["Auto", "Low", "Turbo"]);
    await click(one("[role=option]"));
    await click(one("button"));
    // From the current one, Turbo, up to Low.
    await press("ArrowUp");
    await press("Enter");
    expect(efforts).toEqual([undefined, "low"]);
  });

  test("the arrow keys keep the highlighted level in sight", async () => {
    await show(effort());
    await click(one("button"));
    const { scrollIntoView } = HTMLElement.prototype;
    const scrolled: [string | null, unknown][] = [];
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement, how) {
      scrolled.push([this.textContent, how]);
    };
    try {
      await press("ArrowDown");
      await press("ArrowDown");
      // Already at the last one.
      await press("ArrowDown");
    } finally {
      HTMLElement.prototype.scrollIntoView = scrollIntoView;
    }
    expect(scrolled).toEqual([
      ["Low", { block: "nearest" }],
      ["Turbo", { block: "nearest" }],
    ]);
  });

  test("fits a parent it is contained in, and gives focus where it's told to", async () => {
    const entry = document.createElement("input");
    document.body.append(entry);
    for (const key of ["Enter", "Escape"]) {
      await show(effort({ contained: true, maxHeight: 120, returnFocusTo: { current: entry } }));
      await click(one("button"));
      const panel = one("[data-picker=contained]", host);
      expect(panel.classList.contains("w-full")).toBe(true);
      expect(panel.style.maxWidth).toBe("176px");
      expect(panel.style.maxHeight).toBe("120px");
      await press(key);
      expect(document.activeElement === entry).toBe(true);
    }
  });

  test("a level this model doesn't take shows as Auto", async () => {
    await show(effort({ value: "max" }));
    expect(one("button").textContent).toBe("Auto");
  });

  test("no key pressed inside reaches the window's shortcuts", async () => {
    for (const contained of [false, true]) {
      await show(effort({ contained }));
      await click(one("button"));
      const keys = await windowKeys(async () => {
        await press("t");
        await press("k", { metaKey: true });
        await press("Escape");
      });
      expect(keys).toEqual([]);
    }
  });

  test("closes when the model or its levels change, and opens on a level that exists", async () => {
    const levels = (...effortLevels: string[]) => ({ ...ALPHA.capabilities, effortLevels });
    const isOpen = () => all("[role=listbox]").length > 0;
    await show(effort({ value: "turbo" }));
    await click(one("button"));
    // The same model from a refreshed list changes nothing.
    await show(
      effort({ value: "turbo", model: { ...ALPHA, capabilities: levels("low", "turbo") } }),
    );
    expect(isOpen()).toBe(true);
    await show(effort({ value: "turbo", model: { ...ALPHA, capabilities: levels("low") } }));
    expect(isOpen()).toBe(false);
    await click(one("button"));
    const active = one("[role=listbox]").getAttribute("aria-activedescendant");
    expect(all("[role=option]").find(({ id }) => id === active)?.textContent).toBe("Auto");
    await show(effort({ model: { ...ALPHA, modelId: "alpha-2", capabilities: levels("low") } }));
    expect(isOpen()).toBe(false);
    // Nor does it come back open after a model without levels.
    await click(one("button"));
    await show(effort({ model: BETA }));
    await show(effort());
    expect(isOpen()).toBe(false);
  });

  test("takes focus as it opens, not on every render", async () => {
    await show(effort());
    await click(one("button"));
    expect(document.activeElement).toBe(one("[role=listbox]"));
    const option = one("[role=option]");
    option.focus();
    await show(effort({ label: "Other effort" }));
    // Compared here, as a failed match would print the whole page.
    expect(document.activeElement === option).toBe(true);
  });

  test("is not there for a model without levels, or without a model", async () => {
    await show(effort({ model: BETA }));
    expect(host.innerHTML).toBe("");
    await show(effort({ model: undefined }));
    expect(host.innerHTML).toBe("");
  });
});

describe("Settings > AI", () => {
  const section = () => show(ui.createElement(ui.AiSection));
  const text = () => document.body.textContent ?? "";
  const headings = () => all("h3").map((each) => each.textContent);
  const toggle = (name: string) => one(`[role=switch][aria-label="${name}"]`);
  const push = (next: AiState) =>
    ui.act(async () => {
      state = next;
      for (const listener of changeListeners) listener(next);
    });
  const withPrivacy = (from: AiState, on: Partial<AiState["preferences"]["privacy"]>): AiState => ({
    ...from,
    preferences: { ...from.preferences, privacy: { ...from.preferences.privacy, ...on } },
  });
  // One account, of the API key kind.
  const single: AiState = { ...base, connections: [connection()], models: [ALPHA, BETA] };

  test("with nothing connected, offers the ways to connect and says what that does", async () => {
    state = off;
    await section();
    expect(text()).toContain("Cal's own AI for Quick Entry, Ask AI, and meeting notes.");
    expect(headings()).toEqual(["Use AI in Cal"]);
    expect(text()).toContain("Uses your ChatGPT plan. No API key needed. Connecting turns AI on.");
    expect(text()).toContain("Use an API key instead");
    expect(text().match(/Connecting turns AI on/g)).toHaveLength(2);
    expect(all("[role=switch]")).toEqual([]);
    expect(callsTo("refreshModels")).toEqual([]);
    // Leftovers can be removed all the same.
    await click(button("Advanced"));
    expect(button("Clear cached models")).toBeDefined();
    expect(button("Remove all accounts")).toBeDefined();
    expect(text()).not.toContain("thinking effort");
  });

  test("the first account brings the switch, and says AI is now on", async () => {
    state = off;
    await section();
    await push(single);
    const notice = "AI is now on. You can turn it off anytime here.";
    expect(all("[role=status]").map((each) => each.textContent)).toContain(notice);
    expect(headings()).toEqual(["Accounts", "Models", "What AI can see"]);
    expect(toggle("AI in Cal").getAttribute("aria-checked")).toBe("true");
    // A second one isn't news.
    await push(base);
    await click(toggle("AI in Cal"));
    expect(callsTo("setEnabled")).toEqual([["setEnabled", false]]);
    await push({ ...base, enabled: false });
    expect(text()).not.toContain(notice);
    await push(base);
    expect(text()).not.toContain(notice);
    expect(text()).toContain("AI is on. You can turn it off anytime");
  });

  test("opened with an account there already, nothing is new", async () => {
    await section();
    expect(text()).not.toContain("AI is now on");
  });

  test("off, models are hidden, and what AI can see too unless some of it is on", async () => {
    state = { ...base, enabled: false };
    await section();
    expect(headings()).toEqual(["Accounts"]);
    await click(button("Advanced"));
    expect(text()).toContain("Clear cached models");
    expect(text()).not.toContain("thinking effort");
    await push(withPrivacy(state, { shareAvailability: true }));
    expect(headings()).toEqual(["Accounts", "What AI can see"]);
    // Nor does removing every account hide a switch that is on.
    await push(withPrivacy(off, { includeEventTitles: true }));
    expect(headings()).toEqual(["Use AI in Cal", "What AI can see"]);
    await click(toggle("Event names"));
    expect(callsTo("setPrivacy")).toEqual([["setPrivacy", { includeEventTitles: false }]]);
  });

  test("a ChatGPT sign-in under way outlives an API key connected meanwhile", async () => {
    state = off;
    const { promise, resolve } = Promise.withResolvers<void>();
    signingIn = promise;
    await section();
    await click(button("Sign in with ChatGPT"));
    await click(button("Add key…"));
    await type("input[aria-label='API key']", "sk-secret-value");
    const { promise: checked, resolve: accept } = Promise.withResolvers<void>();
    checkingKey = checked;
    await click(button("Connect"));
    await push(single);
    await ui.act(async () => accept());
    expect(all("form")).toEqual([]);
    expect(headings()[0]).toBe("Accounts");
    expect(text()).toContain("Finish signing in in your browser");
    // It isn't part of what the closed button opens.
    const more = button("Add another account");
    const region = () => document.getElementById(more.getAttribute("aria-controls") ?? "");
    expect([more.getAttribute("aria-expanded"), region()?.textContent]).toEqual(["false", ""]);
    await click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(region()?.textContent).toContain("Finish signing in in your browser");
    expect(text().match(/Finish signing in/g)).toHaveLength(1);
    await click(more);
    await click(button("Cancel"));
    expect(callsTo("cancelConnect")).toHaveLength(1);
    await ui.act(async () => resolve());
    expect(text()).not.toContain("Finish signing in in your browser");
    expect(callsTo("connectChatGpt")).toHaveLength(1);
  });

  test("a key half typed stays when another account connects", async () => {
    state = off;
    await section();
    await click(button("Add key…"));
    await type("input[aria-label='API key']", "sk-secret-value");
    await push(single);
    expect(keyField()).toBe("sk-secret-value");
    // Nor do opening and closing the other ways to connect touch it, or count it as theirs.
    const more = button("Add another account");
    for (const open of ["false", "true", "false"]) {
      expect(more.getAttribute("aria-expanded")).toBe(open);
      const region = document.getElementById(more.getAttribute("aria-controls") ?? "");
      expect(region && all("form", region).length).toBe(0);
      expect(keyField()).toBe("sk-secret-value");
      await click(more);
    }
  });

  test("the key form says that connecting turns AI on, only while no account is there", async () => {
    const notice = "Connecting turns AI on.";
    const note = "keeps it encrypted on this Mac.";
    state = off;
    await section();
    await click(button("Add key…"));
    expect(one("form").textContent).toContain(`${note} ${notice}`);
    await push(single);
    expect(one("form").textContent).toContain(note);
    expect(one("form").textContent).not.toContain(notice);
  });

  test("a key form opened beside an account says so once that account is removed", async () => {
    state = single;
    await section();
    await click(button("Add another account"));
    await click(button("Add key…"));
    expect(one("form").textContent).not.toContain("Connecting turns AI on.");
    await type("input[aria-label='API key']", "sk-secret-value");
    await push(off);
    expect(one("form").textContent).toContain("Connecting turns AI on.");
    expect(keyField()).toBe("sk-secret-value");
  });

  test("one account: Cal's own choice shows, and says that it is", async () => {
    state = single;
    await section();
    expect(button("Ask AI in Quick Entry model: Alpha, API key")).toBeDefined();
    expect(button("Meeting notes model: Alpha, API key")).toBeDefined();
    expect(text().match(/Chosen automatically/g)).toHaveLength(2);
    // The effort is under Advanced, and setting it makes the model the user's choice.
    expect(all("[aria-label*='thinking effort']")).toEqual([]);
    await click(button("Advanced"));
    await click(button("Meeting notes thinking effort: Auto"));
    await press("ArrowDown");
    await press("Enter");
    expect(callsTo("setDefaultModel")).toEqual([["setDefaultModel", "smart", ref(ALPHA), "low"]]);
  });

  test("a saved model gone from its list: shows the one that runs, and says so", async () => {
    const saved = { model: { connectionId: "a", modelId: "retired-1" }, effort: "max" };
    state = { ...single, preferences: { ...single.preferences, defaults: { smart: saved } } };
    await section();
    expect(button("Meeting notes model: Alpha, API key")).toBeDefined();
    expect(text().match(/Saved model unavailable\. Using this model\./g)).toHaveLength(1);
    await click(button("Advanced"));
    expect(button("Meeting notes thinking effort: Auto")).toBeDefined();
    // The choice isn't replaced by itself.
    expect(callsTo("setDefaultModel")).toEqual([]);
    // Without any list, there is only the saved one to name.
    await push({ ...state, models: [] });
    expect(button("Meeting notes model: Retired 1, API key")).toBeDefined();
    expect(text()).not.toContain("Saved model unavailable");
  });

  test("models still on their way are said to be, not missing", async () => {
    state = { ...single, models: [], refreshing: ["a"] };
    await section();
    expect(text().match(/Loading models…/g)).toHaveLength(2);
    await push({ ...state, refreshing: [] });
    expect(text().match(/No models yet/g)).toHaveLength(2);
  });

  test("two accounts and no choice: asks which, and never picks who pays", async () => {
    await section();
    expect(text().match(/Choose which account to use/g)).toHaveLength(2);
    expect(button("Ask AI in Quick Entry model: Choose model")).toBeDefined();
    await click(button("Advanced"));
    expect(all("[aria-label*='thinking effort']")).toEqual([]);
    expect(callsTo("setDefaultModel")).toEqual([]);
  });

  test("fetches the lists that are due when it opens, once", async () => {
    await section();
    await ui.act(async () => {
      for (const listener of changeListeners) listener({ ...base, refreshing: ["a"] });
    });
    // Without `force`, so main skips fresh lists.
    expect(callsTo("refreshModels")).toEqual([["refreshModels"]]);
  });

  test("signing in with ChatGPT waits for the browser and can be given up on", async () => {
    state = off;
    const { promise, reject } = Promise.withResolvers<void>();
    signingIn = promise;
    await section();
    await click(button("Sign in with ChatGPT"));
    expect(callsTo("connectChatGpt")).toEqual([["connectChatGpt", undefined]]);
    expect(host.textContent).toContain("Finish signing in in your browser");
    await click(button("Cancel"));
    expect(callsTo("cancelConnect")).toHaveLength(1);
    await ui.act(async () => reject({ code: "cancelled", message: "Cancelled." }));
    // Giving up isn't an error.
    expect(all("[role=alert]")).toEqual([]);
    signingIn = Promise.reject({ code: "auth_invalid", message: "Turned down." });
    await click(button("Sign in with ChatGPT"));
    expect(one("[role=alert]").textContent).toBe("Turned down.");
  });

  test("a ChatGPT connection says it is a plan, whose, and how to manage or renew it", async () => {
    await section();
    const row = one("[data-connection=b]");
    for (const part of ["ChatGPT plan", "sam@example.com", "Manage usage"])
      expect(row.textContent).toContain(part);
    // How many models, refreshing and disconnecting wait inside.
    expect(row.textContent).not.toMatch(/models|Refresh|Disconnect/);
    expect(one("a", row).getAttribute("href")).toBe("https://chatgpt.com/settings/usage");
    expect(row.textContent).not.toContain("Reconnect");
    await ui.act(async () => {
      const connections = base.connections.map((each) =>
        each.id === "b" ? { ...each, status: "expired" as const } : each,
      );
      for (const listener of changeListeners) listener({ ...base, connections });
    });
    expect(row.textContent).toContain("Expired");
    await click(button("Reconnect"));
    expect(callsTo("connectChatGpt")).toEqual([["connectChatGpt", "b"]]);
  });

  test("Claude Code is offered only by builds that may use it", async () => {
    await section();
    await click(button("Add another account"));
    const offer = "Uses the Claude plan signed in to Claude Code";
    expect(host.textContent).not.toContain(offer);
    await ui.act(async () => {
      for (const listener of changeListeners) listener({ ...base, claudeAgentEnabled: true });
    });
    expect(host.textContent).toContain(offer);
    await click(button("Connect"));
    expect(callsTo("connectClaudeAgent")).toHaveLength(1);
  });

  test("Sign in with ChatGPT is offered only by builds that may use it", async () => {
    state = { ...off, chatGptOAuthEnabled: false };
    await section();
    expect(host.textContent).not.toContain("Sign in with ChatGPT");
    expect(host.textContent).toContain("Use an API key");
    expect(host.textContent).not.toContain("instead");
  });

  test("privacy switches change one thing each", async () => {
    await section();
    await click(toggle("Event notes"));
    expect(callsTo("setPrivacy")).toEqual([["setPrivacy", { includeEventNotes: true }]]);
  });

  test("without a vault it says so and takes no key", async () => {
    state = { ...off, vaultAvailable: false };
    await section();
    expect(one("[role=alert]").textContent).toContain("macOS Keychain");
    for (const name of ["Add key…", "Sign in with ChatGPT"])
      expect(button(name).hasAttribute("disabled")).toBe(true);
    await push({ ...base, vaultAvailable: false });
    expect(one("[role=alert]").textContent).toContain("macOS Keychain");
  });

  test("the key form goes away when the vault does", async () => {
    await section();
    await click(button("Add another account"));
    await click(button("Add key…"));
    await type("input[aria-label='API key']", "sk-secret-value");
    await ui.act(async () => {
      for (const listener of changeListeners) listener({ ...base, vaultAvailable: false });
    });
    expect(all("form")).toEqual([]);
    expect(button("Add key…").hasAttribute("disabled")).toBe(true);
  });

  test("the provider stays put while a key is being checked", async () => {
    let release = () => {};
    checkingKey = new Promise((resolve) => {
      release = resolve;
    });
    await section();
    await click(button("Add another account"));
    await click(button("Add key…"));
    await type("input[aria-label='API key']", "sk-secret-value");
    await click(button("Connect"));
    const checked = () => one("form [role=radio][aria-checked=true]").textContent;
    const before = checked();
    await click(button("Anthropic"));
    expect(checked()).toBe(before);
    await ui.act(async () => release());
    expect(all("form")).toEqual([]);
  });

  test("removing every connection takes a second, separate click", async () => {
    await section();
    await click(button("Advanced"));
    await click(button("Remove all accounts"));
    expect(callsTo("clearAllConnections")).toEqual([]);
    await click(button("Cancel"));
    await click(button("Remove all accounts"));
    // The rest of a double click.
    await ui.act(
      async () =>
        void button("Remove all").dispatchEvent(
          new MouseEvent("click", { bubbles: true, detail: 2 }),
        ),
    );
    expect(callsTo("clearAllConnections")).toEqual([]);
    await click(button("Remove all"));
    expect(callsTo("clearAllConnections")).toHaveLength(1);
  });

  test("a key goes to main and leaves the page, whether it connects or is cancelled", async () => {
    await section();
    await click(button("Add another account"));
    await click(button("Add key…"));
    refuseKey = true;
    await type("input[aria-label='API key']", "sk-secret-value");
    expect(one("input[aria-label='API key']").getAttribute("type")).toBe("password");
    await click(button("Connect"));
    expect(one("form [role=alert]").textContent).toBe("The provider didn't accept this key.");
    await click(button("Cancel"));
    await click(button("Add key…"));
    const input = one("input[aria-label='API key']");
    expect(input instanceof HTMLInputElement && input.value).toBe("");
    refuseKey = false;
    await click(button("Anthropic"));
    await type("input[aria-label='API key']", "sk-other-value");
    await click(button("Connect"));
    expect(callsTo("connectApiKey").at(-1)).toEqual([
      "connectApiKey",
      { provider: "anthropic", apiKey: "sk-other-value" },
    ]);
    expect(all("form")).toEqual([]);
  });

  const keyField = () => {
    const input = one("input[aria-label='API key']");
    if (!(input instanceof HTMLInputElement)) throw new Error("Not an input");
    return input.value;
  };

  test("a key typed for one provider isn't there for another", async () => {
    await section();
    await click(button("Add another account"));
    await click(button("Add key…"));
    refuseKey = true;
    await type("input[aria-label='API key']", "sk-secret-value");
    await click(button("Connect"));
    expect(all("form [role=alert]")).toHaveLength(1);
    await type("input[aria-label='API key']", "sk-secret-value");
    // The provider already chosen is no change.
    await click(button("OpenAI"));
    expect(keyField()).toBe("sk-secret-value");
    await click(button("Anthropic"));
    expect(keyField()).toBe("");
    expect(all("form [role=alert]")).toEqual([]);
    expect(button("Connect").hasAttribute("disabled")).toBe(true);
  });

  test("a key leaves the form as it is sent, and a refused one doesn't come back", async () => {
    let release = () => {};
    checkingKey = new Promise((resolve) => {
      release = resolve;
    });
    refuseKey = true;
    await section();
    await click(button("Add another account"));
    await click(button("Add key…"));
    await type("input[aria-label='API key']", " sk-secret-value ");
    await click(button("Connect"));
    expect(keyField()).toBe("");
    await ui.act(async () => release());
    expect(keyField()).toBe("");
    expect(one("form [role=alert]").textContent).toBe("The provider didn't accept this key.");
    expect(callsTo("connectApiKey")).toEqual([
      ["connectApiKey", { provider: "openai", apiKey: "sk-secret-value" }],
    ]);
  });

  test("shows a connection's trouble and, opened, its models", async () => {
    state = {
      ...base,
      connections: [
        connection({
          status: "error",
          lastError: { code: "auth_invalid", message: "Bad key." },
          lastRefreshedAt: Date.now() - 3 * 60 * 60 * 1000,
        }),
      ],
    };
    await section();
    const card = one("[data-connection=a]");
    for (const part of ["OpenAI", "API key", "…72F9", "Error", "Bad key."])
      expect(card.textContent).toContain(part);
    await click(one("[aria-expanded]", card));
    expect(card.textContent).toContain("2 models · Refreshed 3 hours ago");
    expect(all("li", card).map((each) => each.textContent)).toEqual([
      "AlphaLow to Turbo effort",
      "BetaUnverified",
    ]);
    await click(button("Refresh OpenAI"));
    expect(callsTo("refreshModels").at(-1)).toEqual(["refreshModels", "a", { force: true }]);
    await click(button("Disconnect"));
    expect(callsTo("disconnect")).toEqual([]);
    await click(button("Disconnect"));
    expect(callsTo("disconnect")).toEqual([["disconnect", "a"]]);
  });

  test("a default whose connection is gone asks for another, and keeps nothing by itself", async () => {
    state = {
      ...base,
      preferences: {
        ...base.preferences,
        defaults: {
          fast: { model: { connectionId: "gone", modelId: "alpha-1" }, effort: "max" },
          smart: { model: ref(ALPHA), effort: "low" },
        },
      },
    };
    await section();
    expect(document.body.textContent).toContain("Connection disconnected. Choose a model.");
    await click(button("Advanced"));
    expect(all("[aria-label^='Ask AI in Quick Entry thinking effort']")).toEqual([]);
    expect(one("[aria-label^='Meeting notes thinking effort']").textContent).toBe("Low");
    expect(callsTo("setDefaultModel")).toEqual([]);
    await click(button("Ask AI in Quick Entry model: Reconnect or choose"));
    await type(SEARCH, "alpha");
    await press("Enter");
    // "max" isn't one of Alpha's levels, so it isn't carried over.
    expect(callsTo("setDefaultModel")).toEqual([
      ["setDefaultModel", "fast", ref(ALPHA), undefined],
    ]);
  });
});

describe("Settings > Connected apps, on this Mac", () => {
  const LOCAL = "Let apps on this Mac use Cal";
  const control = (name: string) =>
    one(`button[role=switch][aria-label='${name}']`) as HTMLButtonElement;
  const shown = () => all("button[role=switch]").map((each) => each.getAttribute("aria-label"));
  const text = () => document.body.textContent ?? "";
  const section = () => show(ui.createElement(ui.McpSection, { account: SIGNED_OUT }));
  const WARNING = "any program running under your macOS login can read Cal's local token";

  test("is off, and what it shares can be chosen only while it is on", async () => {
    await section();
    expect(text()).toContain("This is separate from AI inside Cal.");
    expect(text()).toContain(WARNING);
    expect(text()).toContain("separately from Settings > AI");
    expect(text()).toContain("Stopped");
    expect(shown()).toEqual([LOCAL]);
    expect(text()).not.toContain("Claude Desktop");
    await click(control(LOCAL));
    expect(text()).toContain("Running");
    expect(text()).toContain(WARNING);
    expect(text()).toContain("⌘Z in Cal doesn't undo these");
    expect(button("Install in Claude Desktop")).toBeDefined();
    // Transcripts come only after summaries.
    expect(shown()).toEqual([LOCAL, "Allow calendar event edits", "Share meeting summaries"]);
    await click(control("Allow calendar event edits"));
    await click(control("Share meeting summaries"));
    await click(control("Share raw meeting transcripts"));
    expect(callsTo("mcp.setPrefs").map(([, patch]) => patch)).toEqual([
      { enabled: true },
      { allowCalendarWrites: true },
      { allowMeetingSummaries: true },
      { allowMeetingTranscripts: true },
    ]);
    expect(text()).toContain("Cal keeps transcripts on this Mac");
  });

  test("off, what was left allowed still shows and can be turned off first", async () => {
    mcpState = {
      ...mcpState,
      prefs: {
        enabled: false,
        allowCalendarWrites: true,
        allowMeetingSummaries: true,
        allowMeetingTranscripts: true,
      },
    };
    await section();
    expect(shown()).toEqual([
      LOCAL,
      "Allow calendar event edits",
      "Share meeting summaries",
      "Share raw meeting transcripts",
    ]);
    expect(text()).toContain("Still allowed, for when you turn this on again");
    expect(text()).not.toContain("Copy Claude Code command");
    for (const name of [
      "Share raw meeting transcripts",
      "Share meeting summaries",
      "Allow calendar event edits",
    ]) {
      expect(control(name).disabled).toBe(false);
      await click(control(name));
      expect(shown()).not.toContain(name);
    }
    expect(shown()).toEqual([LOCAL]);
    expect(mcpState.prefs).toEqual(MCP_PREFS_OFF);
  });

  test("says why it couldn't start, and when a change fails", async () => {
    mcpState = {
      ...mcpState,
      prefs: { ...MCP_PREFS_OFF, enabled: true },
      status: "error",
      error: "Local MCP couldn't start.",
    };
    await section();
    expect(document.body.textContent).toContain("Local MCP couldn't start.");
    mcpRefusal = "Build it first.";
    await click(button("Install in Claude Desktop"));
    expect(callsTo("mcp.install")).toHaveLength(1);
    expect(ui.toasts.get().toast?.message).toBe("Build it first.");
  });

  test("copies the command for Claude Code, and says so", async () => {
    let copied = "";
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          copied = text;
        },
      },
    });
    mcpState = { ...mcpState, prefs: { ...MCP_PREFS_OFF, enabled: true }, status: "running" };
    await show(ui.createElement(ui.McpSection, { account: SIGNED_IN }));
    await click(button("Copy Claude Code command"));
    expect(copied).toBe("claude mcp add cal -- node '/Cal/cal-mcp.mjs'");
    expect(button("Copied")).toBeDefined();
    expect(text()).not.toContain("Copy remote command");
    await click(button("Connect an app"));
    await click(button("Copy remote command"));
    expect(copied).toBe("claude mcp add --transport http cal 'https://cal.convex.site/mcp'");
    await click(button("Copy address"));
    expect(copied).toBe("https://cal.convex.site/mcp");
  });

  test("shows apps away from this Mac only when it has an address", async () => {
    mcpState = { ...mcpState, remote: undefined };
    await section();
    expect(text()).toContain("On this Mac");
    expect(text()).not.toContain("Away from this Mac");
  });
});

describe("Settings > Connected apps, away from this Mac", () => {
  const SHARE = "Share when you're busy";
  const share = () => one(`button[role=switch][aria-label="${SHARE}"]`) as HTMLButtonElement;
  const section = (account: Account) => show(ui.createElement(ui.McpSection, { account }));
  const text = () => document.body.textContent ?? "";
  const grant = (clientName: string, clientHost: string): RemoteGrant => ({
    familyId: clientHost,
    clientId: `https://${clientHost}/client`,
    clientName,
    clientHost,
    scopes: ["tasks:read", "schedule:write"],
    createdAt: 1,
    lastUsedAt: new Date(2026, 9, 28, 12).getTime(),
  });

  const EXPIRED = { ...SIGNED_IN, sync: { ...SYNC, needsSignIn: true } };
  const shares = () => all(`button[role=switch][aria-label="${SHARE}"]`);

  test("without signing in, there is only the way to sign in", async () => {
    await section(SIGNED_OUT);
    expect(text()).toContain("Sign in to Cal");
    expect(shares()).toHaveLength(0);
    for (const name of ["Connect an app", "Details", "within 15 minutes"])
      expect(text()).not.toContain(name);
    expect(callsTo("mcp.listOAuthGrants")).toEqual([]);
    await click(button("Sign in…"));
    expect(ui.ui.get().overlay).toBe("signIn");
  });

  test("with an expired sign-in, uploads can be cleared but sharing can't be turned on", async () => {
    await section(EXPIRED);
    expect(text()).toContain("Your sign-in has expired");
    for (const name of ["Connect an app", "within 15 minutes"]) expect(text()).not.toContain(name);
    expect([share().getAttribute("aria-checked"), share().disabled]).toEqual(["false", true]);
    await click(share());
    expect(callsTo("mcp.setShareBusySlots")).toEqual([]);
    // Another Mac may have uploaded some.
    await click(button("Details"));
    await click(button("Clear uploaded busy times now"));
    expect(callsTo("mcp.clearBusySlots")).toEqual([["mcp.clearBusySlots", "ana"]]);
    expect(callsTo("mcp.listOAuthGrants")).toEqual([]);
  });

  test("sharing can be ended while the sign-in has expired", async () => {
    mcpState = { ...mcpState, shareBusySlots: true };
    await section(EXPIRED);
    expect(share().disabled).toBe(false);
    await click(share());
    expect(callsTo("mcp.setShareBusySlots")).toEqual([["mcp.setShareBusySlots", false, "ana"]]);
    expect(share().disabled).toBe(true);
    // Clearing stays in reach.
    expect(button("Details")).toBeDefined();
  });

  test("times still to be deleted, and trouble with them, show whatever the sign-in", async () => {
    mcpState = { ...mcpState, clearingBusySlots: true, busySlotsError: "Couldn't save it." };
    for (const account of [SIGNED_OUT, EXPIRED, SIGNED_IN]) {
      await section(account);
      expect(text()).toContain("not all deleted yet");
      expect(button("Details")).toBeDefined();
      expect(one("[role=alert]").textContent).toBe("Couldn't save it.");
    }
  });

  test("busy times are off until turned on, and can be cleared", async () => {
    await section(SIGNED_IN);
    // Whether or not Local MCP is on.
    expect([share().getAttribute("aria-checked"), share().disabled]).toEqual(["false", false]);
    expect(text()).toContain("Sends only start and end times");
    expect(text()).not.toContain("Never titles");
    await click(button("Details"));
    expect(text()).toContain("only the start and end times");
    expect(text()).toContain("Never titles, notes, attendees or calendar names");
    await click(share());
    expect(callsTo("mcp.setShareBusySlots")).toEqual([["mcp.setShareBusySlots", true, "ana"]]);
    expect(share().getAttribute("aria-checked")).toBe("true");
    await click(button("Clear uploaded busy times now"));
    expect(callsTo("mcp.clearBusySlots")).toEqual([["mcp.clearBusySlots", "ana"]]);
    expect(share().getAttribute("aria-checked")).toBe("false");
  });

  test("another Mac's times can be cleared without sharing from this one", async () => {
    await section(SIGNED_IN);
    expect(share().getAttribute("aria-checked")).toBe("false");
    await click(button("Details"));
    await click(button("Clear uploaded busy times now"));
    expect(callsTo("mcp.clearBusySlots")).toEqual([["mcp.clearBusySlots", "ana"]]);
    expect(callsTo("mcp.setShareBusySlots")).toEqual([]);
    mcpRefusal = "The account signed in to Cal has changed.";
    await click(button("Clear uploaded busy times now"));
    expect(ui.toasts.get().toast?.message).toBe(mcpRefusal);
    // It is an account's, so there is nothing to clear without one.
    await section(SIGNED_OUT);
    expect(text()).not.toContain("Clear now");
  });

  test("says which times are uploaded, and which are left out", async () => {
    await section(SIGNED_IN);
    await click(button("Details"));
    expect(text()).toContain("for the past 24 hours and next 30 days");
    expect(text()).toContain("All-day, declined and free events are left out");
    expect(text()).toContain("hidden calendars and those you treat as free");
  });

  test("warns when the choice can't be read or saved", async () => {
    await section(SIGNED_IN);
    expect(all("[role=alert]")).toEqual([]);
    mcpState = { ...mcpState, busySlotsError: "Cal couldn't save your choice." };
    await ui.act(async () => mcpListener?.(mcpState));
    expect(one("[role=alert]").textContent).toBe("Cal couldn't save your choice.");
  });

  test("lists the assistants connected, and disconnects one", async () => {
    grants = [grant("Claude", "claude.ai"), grant("ChatGPT", "chatgpt.com")];
    await section(SIGNED_IN);
    expect(text()).toContain("Claude (claude.ai)");
    expect(text()).toContain("see to-dos, projects and areas, change time blocks.");
    expect(text()).toMatch(/Last used [^.]*2026/);
    expect(text()).toContain("within 15 minutes");
    expect(button("Disconnect all")).toBeDefined();
    await click(button("Disconnect Claude (claude.ai)"));
    expect(callsTo("mcp.revokeOAuthGrant")).toEqual([["mcp.revokeOAuthGrant", "claude.ai"]]);
    expect(text()).not.toContain("Claude (claude.ai)");
    expect(text()).toContain("ChatGPT (chatgpt.com)");
    // One can be ended by its own button.
    expect(text()).not.toContain("Disconnect all");
  });

  test("disconnects all, after asking", async () => {
    grants = [grant("Claude", "claude.ai"), grant("ChatGPT", "chatgpt.com")];
    await section(SIGNED_IN);
    await click(button("Disconnect all"));
    expect(callsTo("mcp.revokeAllOAuthGrants")).toEqual([]);
    await click(button("Disconnect all apps"));
    // Of the account whose list was on screen.
    expect(callsTo("mcp.revokeAllOAuthGrants")).toEqual([["mcp.revokeAllOAuthGrants", "ana"]]);
    expect(text()).toContain("None are connected");
  });

  test("says why the list can't be had, keeps what it has, and refreshes", async () => {
    mcpRefusal = "Couldn't reach Cal's server.";
    await section(SIGNED_IN);
    expect(text()).toContain("Couldn't reach Cal's server.");
    expect(text()).not.toContain("None are connected");
    mcpRefusal = undefined;
    grants = [grant("Claude", "claude.ai")];
    await click(button("Refresh connected apps"));
    expect(text()).toContain("Claude (claude.ai)");
    expect(text()).not.toContain("Couldn't reach Cal's server.");
    mcpRefusal = "Offline.";
    await click(button("Disconnect Claude (claude.ai)"));
    expect(ui.toasts.get().toast?.message).toBe("Offline.");
    expect(text()).toContain("Claude (claude.ai)");
  });

  test("an answer from before the effect ran again changes nothing", async () => {
    const answers: PromiseWithResolvers<RemoteGrant[]>[] = [];
    listGrants = () => {
      const answer = Promise.withResolvers<RemoteGrant[]>();
      answers.push(answer);
      return answer.promise;
    };
    // Hiding it cleans up its effects, and showing it runs them again, with its state kept.
    const section = ui.createElement(ui.McpSection, { account: SIGNED_IN });
    for (const mode of ["visible", "hidden", "visible"] as const)
      await show(ui.createElement(ui.Activity, { mode, children: section }));
    expect(answers).toHaveLength(2);
    const refresh = () => button("Refresh connected apps") as HTMLButtonElement;
    const [stale, latest] = answers;
    await ui.act(async () => stale?.resolve([grant("Old", "old.example")]));
    expect(text()).not.toContain("Old (old.example)");
    expect(refresh().disabled).toBe(true);
    await ui.act(async () => latest?.resolve([grant("Claude", "claude.ai")]));
    expect(text()).toContain("Claude (claude.ai)");
    expect(refresh().disabled).toBe(false);
  });

  test("another account starts a list of its own", async () => {
    grants = [grant("Claude", "claude.ai")];
    await section(SIGNED_IN);
    grants = [];
    await section({ ...SIGNED_IN, auth: { status: "signedIn", userId: "ben", email: "b@x.co" } });
    expect(text()).not.toContain("Claude (claude.ai)");
    // Each asked for by name, so that main can refuse the wrong one.
    expect(callsTo("mcp.listOAuthGrants")).toEqual([
      ["mcp.listOAuthGrants", "ana"],
      ["mcp.listOAuthGrants", "ben"],
    ]);
  });
});

function Online() {
  ui.useAiOnlineRefresh();
  return null;
}

describe("coming back online", () => {
  test("fetches the lists that are due, only while AI is on", async () => {
    await show(ui.createElement(Online));
    const online = () => ui.act(async () => void window.dispatchEvent(new Event("online")));
    await online();
    expect(callsTo("refreshModels")).toEqual([["refreshModels"]]);
    state = off;
    await online();
    expect(callsTo("refreshModels")).toHaveLength(1);
  });
});

describe("words", () => {
  test("errors use the message meant for the user, and quote nothing else", () => {
    expect(ui.aiErrorMessage({ code: "network", message: "Couldn't reach the provider." })).toBe(
      "Couldn't reach the provider.",
    );
    expect(ui.aiErrorMessage({ code: "vault_unavailable", message: "x" })).toContain("Keychain");
    expect(ui.aiErrorMessage(new Error("sk-secret"))).not.toContain("sk-secret");
  });

  test("times since a refresh", () => {
    const now = 10 * 24 * 60 * 60 * 1000;
    const ago = (minutes: number) => ui.refreshedText(now - minutes * 60_000, now);
    expect(ui.refreshedText(undefined, now)).toBe("Not refreshed yet");
    expect([ago(0), ago(1), ago(59), ago(60), ago(60 * 49)]).toEqual([
      "Refreshed just now",
      "Refreshed 1 minute ago",
      "Refreshed 59 minutes ago",
      "Refreshed 1 hour ago",
      "Refreshed 2 days ago",
    ]);
  });
});
