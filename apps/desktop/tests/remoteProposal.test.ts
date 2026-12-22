import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type ApplicableProposal, accountDefaults, type Cal, storeSource } from "@cal/app-core";
import type { ExternalEvent } from "@cal/calendar-source";
import type { Intent } from "@cal/intents";
import { LocalStore, SessionError } from "@cal/sync";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Root } from "react-dom/client";
import { openDatabase } from "../src/main/db";
import { remoteEndpoint } from "../src/main/mcp";
import { createProposalLinks } from "../src/main/mcp/links";
import {
  proposalIn,
  type RemoteProposalOptions,
  type RemoteProposals,
  remoteProposals,
} from "../src/main/mcp/remote";
import type { McpBridge, RemoteProposal } from "../src/shared/mcp";

/*
 * Changes proposed over Remote MCP: the link that opens one, main's calls to the server, and
 * the sheet that works the change out again on this Mac and applies it.
 */

const ID = "prop_abc-DEF_123";
const DAY_MS = 24 * 60 * 60 * 1000;

describe("links", () => {
  test("open a proposal", () => {
    expect(proposalIn(`dev.aritra.cal://proposal/${ID}`)).toBe(ID);
    expect(proposalIn(`dev.aritra.cal://proposal/prop_${"a".repeat(100)}`)).toBeDefined();
  });

  test("that are anything else open nothing", () => {
    for (const link of [
      "dev.aritra.cal://proposal/",
      "dev.aritra.cal://proposal/prop_",
      "dev.aritra.cal://proposal/other_abc",
      `dev.aritra.cal://proposal/prop_${"a".repeat(101)}`,
      `dev.aritra.cal://proposal/${ID}/`,
      `dev.aritra.cal://proposal/${ID}/apply`,
      `dev.aritra.cal://proposal/${ID}?apply=1`,
      `dev.aritra.cal://proposal/${ID}#x`,
      `dev.aritra.cal://proposal/${ID}\n`,
      "dev.aritra.cal://proposal/prop_a%2Fb",
      "dev.aritra.cal://proposal/../auth/callback",
      `dev.aritra.cal://proposals/${ID}`,
      `dev.aritra.cal://auth/callback#token=${ID}`,
      `https://proposal/${ID}`,
      ` dev.aritra.cal://proposal/${ID}`,
    ])
      expect(proposalIn(link)).toBeUndefined();
  });
});

test("the server's address comes from the deployment's", () => {
  expect(remoteEndpoint("https://quiet-otter-1.convex.cloud")).toEqual({
    url: "https://quiet-otter-1.convex.site/mcp",
    command: "claude mcp add --transport http cal 'https://quiet-otter-1.convex.site/mcp'",
  });
  expect(remoteEndpoint("https://convex.example.com")).toBeUndefined();
  expect(remoteEndpoint("http://127.0.0.1:3210")).toBeUndefined();
});

// Cal's server as this Mac's session sees it: one proposal, and who has claimed it.
function fakeServer() {
  const server = {
    // Who is signed in here.
    account: { user: "u" as string | undefined, generation: 0 },
    proposal: null as Sent | null,
    // What the next calls do instead of answering, and what runs just before an answer.
    failure: undefined as Error | undefined,
    beforeAnswer: () => {},
    // The next answer to this call is lost on its way back, after the server did its part.
    lose: undefined as "claim" | "finalize" | undefined,
    claimId: undefined as string | undefined,
    calls: [] as string[],
    signIn(user: string) {
      server.account = { user, generation: server.account.generation + 1 };
    },
  };
  const answer = async <T>(call: string, work: () => T) => {
    server.calls.push(call);
    if (server.failure) throw server.failure;
    const value = work();
    server.beforeAnswer();
    if (server.lose === call) {
      server.lose = undefined;
      throw new Error("The connection was lost");
    }
    return value;
  };
  const session: RemoteProposalOptions["session"] = {
    account: () => server.account,
    remoteProposal: () => answer("fetch", () => server.proposal && JSON.stringify(server.proposal)),
    claimRemoteProposal: (_id, claimId) =>
      answer("claim", () => {
        const { proposal } = server;
        if (!proposal) return "not_found";
        if (proposal.status === "applied") return "already_applied";
        if (proposal.status !== "pending") return "settled";
        if (proposal.expiresAt <= Date.now()) return "expired";
        if (server.claimId && server.claimId !== claimId) return "already_claimed";
        server.claimId = claimId;
        return "claimed";
      }),
    releaseRemoteProposal: (_id, claimId) =>
      answer("release", () => {
        if (server.claimId !== claimId) return false;
        server.claimId = undefined;
        return true;
      }),
    finalizeRemoteProposal: (_id, claimId) =>
      answer("finalize", () => {
        if (!server.proposal || server.claimId !== claimId) return false;
        server.proposal = { ...server.proposal, status: "applied" };
        return true;
      }),
  };
  return { server, session };
}
type Sent = Omit<RemoteProposal, "account"> & { ownerId: string };

const sent = (over: Partial<Sent> = {}): Sent => ({
  proposalId: ID,
  ownerId: "u",
  label: "Plan the report",
  status: "pending",
  expiresAt: Date.now() + 60_000,
  intents: [],
  ...over,
});

const storeOf = (user: string, db = openDatabase(":memory:")) => {
  const store = new LocalStore(db);
  store.setUser(user);
  return store;
};

describe("main's calls to the server", () => {
  const BY = { user: "u", generation: 0 };
  const setup = (proposal: Sent | null = sent()) => {
    const { server, session } = fakeServer();
    server.proposal = proposal;
    const db = openDatabase(":memory:");
    const store = storeOf("u", db);
    // As after a restart, when only the database is left.
    const start = () => remoteProposals({ session, store: new LocalStore(db) });
    return { server, session, store, start, remote: remoteProposals({ session, store }) };
  };
  // A proposal as this Mac worked it out, adding one to-do.
  const adding = (title: string): ApplicableProposal => ({
    id: ID,
    label: "Add",
    preconditions: [],
    collectionPreconditions: [],
    changes: [
      {
        kind: "insert",
        table: "tasks",
        uuid: `new-${title}`,
        after: { title, when: "inbox", position: 1 },
        summary: "Add",
      },
    ],
    requiresLocalFinalization: false,
  });

  test("say what to do when signed out or offline", async () => {
    for (const code of ["signed_out", "needs_sign_in", "offline"] as const) {
      const { server, remote } = setup();
      server.failure = new SessionError(code);
      await expect(remote.fetchRemoteProposal(ID)).rejects.toMatchObject({ code });
      await expect(remote.claimRemoteProposal(ID, BY)).rejects.toMatchObject({ code });
    }
    const { server, remote } = setup();
    server.account = { user: undefined, generation: 1 };
    await expect(remote.fetchRemoteProposal(ID)).rejects.toMatchObject({ code: "signed_out" });
    expect(server.calls).toEqual([]);
  });

  test("never pass on what the network said", async () => {
    const { server, remote } = setup();
    server.failure = new Error("connect ECONNREFUSED secret");
    const error = await remote.fetchRemoteProposal(ID).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ code: "offline" });
    expect(String(error)).not.toContain("secret");
  });

  test("refuse an answer that isn't a proposal", async () => {
    const { session, store } = setup();
    const answering = (json: string | null) =>
      remoteProposals({
        session: { ...session, remoteProposal: async () => json },
        store,
      }).fetchRemoteProposal(ID);
    expect(await answering(null)).toBeNull();
    const { ownerId: _, ...ownerless } = sent();
    const bad = ['{"proposalId":"prop_a"}', "null", "", "{", "<html>", JSON.stringify(ownerless)];
    for (const json of bad)
      await expect(answering(json)).rejects.toMatchObject({
        code: "unreadable",
        message: "This version of Cal can't read that change.",
      });
  });

  test("apply only what this Mac has claimed", async () => {
    const { server, store, remote } = setup();
    expect(() => remote.applyRemoteProposal(adding("A"), {}, BY)).toThrow("Try again");
    // Another Mac has it.
    server.claimId = "other";
    expect(await remote.claimRemoteProposal(ID, BY)).toBe("already_claimed");
    expect(() => remote.applyRemoteProposal(adding("A"), {}, BY)).toThrow("Try again");
    expect(store.list("tasks")).toEqual([]);

    server.claimId = undefined;
    expect(await remote.claimRemoteProposal(ID, BY)).toBe("claimed");
    expect(remote.applyRemoteProposal(adding("A"), {}, BY)).toMatchObject({ ok: true });
    expect(store.list("tasks")).toHaveLength(1);
    // Applied, it is never given back, and never applied again.
    await remote.releaseRemoteProposal(ID, BY);
    expect(server.calls).not.toContain("release");
    expect(() => remote.applyRemoteProposal(adding("B"), {}, BY)).toThrow("Try again");
  });

  test("claim again as the same Mac when the answer was lost, over a restart too", async () => {
    const { server, remote, start } = setup();
    server.lose = "claim";
    await expect(remote.claimRemoteProposal(ID, BY)).rejects.toMatchObject({ code: "offline" });
    const { claimId } = server;
    expect(claimId).toBeString();
    expect(await start().claimRemoteProposal(ID, BY)).toBe("claimed");
    expect(server.claimId).toBe(claimId);
  });

  test("report it again when the answer was lost, over a restart too", async () => {
    const { server, remote, start } = setup();
    await remote.claimRemoteProposal(ID, BY);
    remote.applyRemoteProposal(adding("A"), {}, BY);
    server.lose = "finalize";
    await expect(remote.markRemoteProposalFinalized(ID, BY)).rejects.toMatchObject({
      code: "offline",
    });
    const again = start();
    expect(await again.markRemoteProposalFinalized(ID, BY)).toBe(true);
    expect(server.proposal?.status).toBe("applied");
    // Once the server has answered there is nothing more to say.
    expect(await again.markRemoteProposalFinalized(ID, BY)).toBe(true);
    expect(server.calls.filter((call) => call === "finalize")).toHaveLength(2);
  });

  describe("when another account signs in", () => {
    test("throw away an answer still on its way", async () => {
      const { server, remote, store } = setup();
      server.beforeAnswer = () => {
        server.signIn("b");
        store.setUser("b");
      };
      const changed = { code: "account_changed" };
      await expect(remote.fetchRemoteProposal(ID)).rejects.toMatchObject(changed);
      server.account = BY;
      store.setUser("u");
      await expect(remote.claimRemoteProposal(ID, BY)).rejects.toMatchObject(changed);
      expect(() =>
        remote.applyRemoteProposal(adding("A"), {}, { user: "b", generation: 1 }),
      ).toThrow("Try again");
    });

    test("refuse a proposal the server gives for an account that isn't here yet", async () => {
      const { remote } = setup(sent({ ownerId: "b" }));
      await expect(remote.fetchRemoteProposal(ID)).rejects.toMatchObject({
        code: "account_changed",
      });
    });

    test("write nothing to its records, nor to the first one's after it came back", async () => {
      const { server, remote, store } = setup();
      const found = await remote.fetchRemoteProposal(ID);
      expect(found?.account).toEqual(BY);
      await remote.claimRemoteProposal(ID, BY);

      server.signIn("b");
      store.setUser("b");
      const now = { ...server.account, user: "b" };
      for (const by of [BY, now])
        expect(() => remote.applyRemoteProposal(adding("A"), {}, by)).toThrow("has changed");
      expect(store.list("tasks")).toEqual([]);
      expect(store.pendingCount()).toBe(0);
      expect(store.isProposalApplied(ID)).toBe(false);

      server.signIn("u");
      store.setUser("u");
      expect(() => remote.applyRemoteProposal(adding("A"), {}, BY)).toThrow("has changed");
      expect(store.list("tasks")).toEqual([]);
    });

    test("write nothing while the records are still the other's", async () => {
      const { server, remote, store } = setup();
      server.account = { user: "b", generation: 1 };
      await expect(
        remote.claimRemoteProposal(ID, { user: "b", generation: 1 }),
      ).rejects.toMatchObject({ code: "account_changed" });
      expect(store.list("tasks")).toEqual([]);
    });
  });
});

describe("links on their way to the window", () => {
  const setup = () => {
    const window = { name: "main" };
    const got: string[] = [];
    let windows = [window];
    const links = createProposalLinks<typeof window>({
      windows: () => windows,
      send: (_window, _channel, id) => got.push(String(id)),
    });
    return { window, got, links, close: () => (windows = []) };
  };

  test("wait for a page that has loaded but isn't listening yet", () => {
    const { window, got, links } = setup();
    links.open("prop_a");
    links.open("prop_b");
    // Sent now, they would be lost.
    expect(got).toEqual([]);
    expect(links.take(window)).toEqual(["prop_a", "prop_b"]);
    links.open("prop_c");
    expect(got).toEqual(["prop_c"]);
    expect(links.take(window)).toEqual([]);
  });

  test("wait again when the page reloads or the window closes", () => {
    const { window, got, links, close } = setup();
    links.take(window);
    links.gone(window);
    links.open("prop_a");
    expect(got).toEqual([]);
    expect(links.take(window)).toEqual(["prop_a"]);
    close();
    links.open("prop_b");
    expect(got).toEqual([]);
    expect(links.take({ name: "next" })).toEqual(["prop_b"]);
  });
});

type Renderer = typeof import("./remoteProposalModules");
let ui: Renderer;

// The sheet while it is open, as App shows it.
function Sheet() {
  const id = ui.useUi((state) => (state.overlay === "proposal" ? state.proposalId : null));
  const key = ui.useUi((state) => state.proposalKey);
  return id
    ? ui.createElement(ui.ProposalReviewSheet, { key: `${id}:${key}`, proposalId: id })
    : null;
}

describe("the review sheet", () => {
  let root: Root;
  let store: LocalStore;
  let cal: Cal;
  let server: ReturnType<typeof fakeServer>["server"];
  let main: RemoteProposals;
  let signedIn: Set<() => void>;
  let events: ExternalEvent[];
  let access: "fullAccess" | "denied";
  let calendarChanged: Set<() => void>;
  let hiddenCalendars: string[];

  // Tomorrow at `hour` on this Mac.
  const at = (hour: number) => {
    const date = new Date();
    date.setDate(date.getDate() + 1);
    date.setHours(hour, 0, 0, 0);
    return date;
  };
  const day = () => {
    const date = at(12);
    const two = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  };
  // A calendar full from yesterday until four days from now.
  const full = (calendarId: string): ExternalEvent => ({
    id: calendarId,
    calendarId,
    title: "Private title",
    start: new Date(Date.now() - DAY_MS).toISOString(),
    end: new Date(Date.now() + 4 * DAY_MS).toISOString(),
    allDay: false,
    busy: true,
    recurring: false,
  });
  const PLAN: Intent[] = [
    { kind: "create_task", title: "Write the report", when: "date", whenDate: day() },
  ];
  // An hour of tomorrow taken in a shown calendar.
  const busy = (hour: number, title: string, over: Partial<ExternalEvent> = {}): ExternalEvent => ({
    ...full("work"),
    id: title,
    title,
    start: at(hour).toISOString(),
    end: at(hour + 1).toISOString(),
    ...over,
  });
  // A block at a time the user named, which no plan may move.
  const AT_THREE: Intent[] = [
    { kind: "create_task", naturalText: `Call Sam ${day()} 3pm ~60m`, title: "Call Sam" },
  ];
  const propose = (intents: Intent[], over: Partial<Sent> = {}) => sent({ intents, ...over });

  // Main itself, as the window reaches it.
  const mcp: Partial<McpBridge> = {
    fetchRemoteProposal: (...args) => main.fetchRemoteProposal(...args),
    claimRemoteProposal: (...args) => main.claimRemoteProposal(...args),
    releaseRemoteProposal: (...args) => main.releaseRemoteProposal(...args),
    applyRemoteProposal: async (...args) => main.applyRemoteProposal(...args),
    markRemoteProposalFinalized: (...args) => main.markRemoteProposalFinalized(...args),
  };
  const auth = {
    onChange: (listener: () => void) => {
      signedIn.add(listener);
      return () => signedIn.delete(listener);
    },
  };
  // What reading the calendar waits for.
  let reading: () => Promise<void>;
  const calendar = {
    access: async () => access,
    calendars: async () =>
      ["work", "home"].map((id) => ({ id, title: id, color: "#3b82f6", account: "me" })),
    events: async (start: string, end: string) => {
      await reading();
      return events.filter(
        (event) =>
          Date.parse(event.end) > Date.parse(start) && Date.parse(event.start) < Date.parse(end),
      );
    },
    onChange: (listener: () => void) => {
      calendarChanged.add(listener);
      return () => calendarChanged.delete(listener);
    },
  };

  beforeAll(async () => {
    GlobalRegistrator.register({ url: "http://localhost/" });
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    Object.assign(window, { cal: { platform: "darwin", config: {}, mcp, auth, calendar, ai: {} } });
    ui = await import("./remoteProposalModules");
  });
  afterAll(async () => {
    await GlobalRegistrator.unregister();
  });
  beforeEach(() => {
    Object.assign(window, { cal: { ...window.cal, mcp, auth, calendar } });
    signedIn = new Set();
    reading = async () => {};
    events = [];
    access = "fullAccess";
    calendarChanged = new Set();
    hiddenCalendars = [];
    store = storeOf("u");
    const fake = fakeServer();
    server = fake.server;
    server.proposal = propose(PLAN);
    main = remoteProposals({ session: fake.session, store });
    cal = ui.createCal(storeSource(store));
    const host = document.createElement("div");
    document.body.append(host);
    root = ui.createRoot(host);
  });
  afterEach(async () => {
    await ui.act(async () => {
      root.unmount();
      ui.closeOverlay();
      ui.toasts.set({ toast: null });
    });
    document.body.replaceChildren();
  });

  const settle = (ms = 20) => ui.act(async () => void (await Bun.sleep(ms)));
  const open = async () => {
    const app = {
      account: accountDefaults,
      device: { ...cal.settings.device, hiddenCalendars },
    } as unknown as import("./remoteProposalModules").AppState;
    await ui.act(async () => {
      ui.openProposal(ID);
      root.render(
        ui.createElement(ui.CalProvider, {
          cal,
          children: ui.createElement(
            ui.AppContext.Provider,
            { value: app },
            ui.createElement(Sheet),
          ),
        }),
      );
    });
    await settle();
  };
  const text = () => document.body.textContent ?? "";
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find((each) => each.textContent?.startsWith(name));
  const click = async (name: string) => {
    const found = button(name);
    if (!found) throw new Error(`No "${name}" button`);
    await ui.act(async () => found.click());
    await settle();
  };
  const coverage = () =>
    document.querySelector("[data-coverage]")?.getAttribute("data-coverage") ?? null;

  test("applies the change as one step that ⌘Z undoes, and tells the server", async () => {
    server.proposal = propose([...PLAN, { kind: "create_project", title: "Reports" }]);
    await open();
    expect(text()).toContain("Plan the report");
    expect(coverage()).toBe("full");
    expect(
      [...document.querySelectorAll("[data-day]")].map((each) => each.getAttribute("data-day")),
    ).toEqual([day(), "none"]);
    expect(store.list("tasks")).toHaveLength(0);

    await click("Apply to Cal");
    expect(store.list("tasks").map(({ title }) => title)).toEqual(["Write the report"]);
    expect(store.list("projects")).toHaveLength(1);
    expect(server.calls).toEqual(["fetch", "claim", "finalize"]);
    expect(server.proposal?.status).toBe("applied");
    expect(ui.ui.get().overlay).toBeNull();
    expect(ui.toasts.get().toast?.action?.label).toBe("Undo");

    await ui.act(async () => void (await cal.history.undo()));
    expect(store.list("tasks")).toHaveLength(0);
    expect(store.list("projects")).toHaveLength(0);
  });

  test("cancelling writes nothing and leaves the proposal open", async () => {
    await open();
    await click("Cancel");
    expect(ui.ui.get().overlay).toBeNull();
    expect(store.list("tasks")).toHaveLength(0);
    expect(server.calls).toEqual(["fetch"]);
  });

  test("plans around this Mac's calendars, without the hidden ones, as they change", async () => {
    // Its first free hour is within days, weekend or not, unless the shown calendar is full.
    const taskUuid = store.insert("tasks", {
      title: "Focus",
      when: "anytime",
      estimate_min: 60,
      position: 1,
    });
    server.proposal = propose([
      {
        kind: "schedule_plan",
        taskUuids: [taskUuid],
        horizonDays: 14,
      },
    ]);
    const start = () =>
      [...document.querySelectorAll("[data-change^='time_blocks/']")].map(
        (each) => each.textContent,
      );
    hiddenCalendars = ["home"];
    events = [full("home")];
    await open();
    const free = start();
    expect(free).toHaveLength(1);
    expect(text()).not.toContain("Private title");

    events = [full("home"), full("work")];
    await ui.act(async () => {
      for (const listener of calendarChanged) listener();
    });
    await settle();
    expect(start()).toHaveLength(1);
    expect(start()).not.toEqual(free);
    expect(coverage()).toBe("full");
  });

  test("says when Cal can't see the calendars, and still leaves it to the user", async () => {
    access = "denied";
    server.proposal = propose([
      { kind: "create_task", tempId: "new", title: "Deep work", when: "anytime", estimateMin: 60 },
      { kind: "schedule_plan", taskUuids: ["new"], horizonDays: 14 },
    ]);
    await open();
    expect(coverage()).toBe("cal_only");
    expect(text()).toContain("these times may clash");
    await click("Apply to Cal");
    expect(store.list("time_blocks")).toHaveLength(1);
  });

  test("explains why there is nothing to review", async () => {
    const cases: [Sent | null, string][] = [
      [null, "no such change"],
      [propose(PLAN, { status: "applied" }), "already applied"],
      [propose(PLAN, { status: "expired" }), "expired"],
      [propose(PLAN, { expiresAt: Date.now() - 1 }), "expired"],
    ];
    for (const [answer, words] of cases) {
      server.proposal = answer;
      await ui.act(async () => ui.closeOverlay());
      await open();
      expect(text()).toContain(words);
      expect(button("Apply to Cal")).toBeUndefined();
    }
  });

  test("loads again when its link is followed while it is open", async () => {
    await open();
    expect(button("Apply to Cal")).toBeDefined();
    server.proposal = propose(PLAN, { status: "applied" });
    await ui.act(async () => ui.openProposal(ID));
    await settle();
    expect(text()).toContain("already applied");
    expect(button("Apply to Cal")).toBeUndefined();
    // And from a message back to the change.
    server.proposal = propose(PLAN);
    await ui.act(async () => ui.openProposal(ID));
    await settle();
    expect(button("Apply to Cal")).toBeDefined();
  });

  test("offers to sign in when signed out, and to try again when offline", async () => {
    server.failure = new SessionError("offline");
    await open();
    expect(text()).toContain("Couldn't reach Cal's server.");
    expect(button("Sign in")).toBeUndefined();
    server.failure = new SessionError("signed_out");
    await click("Try again");
    expect(text()).toContain("Sign in to Cal on this Mac");
    await click("Sign in");
    expect(ui.ui.get().overlay).toBe("signIn");
  });

  test("isn't applied when it was settled while it was on screen", async () => {
    await open();
    server.proposal = propose(PLAN, { status: "applied" });
    await click("Apply to Cal");
    expect(text()).toContain("already applied");
    expect(store.list("tasks")).toHaveLength(0);
    // Later changes to the records don't bring it back.
    await ui.act(async () => void (await cal.actions.createProject({ title: "Other" })));
    await settle();
    expect(button("Apply to Cal")).toBeUndefined();
  });

  test("isn't applied while the assistant or another Mac has it", async () => {
    await open();
    server.claimId = "other";
    await click("Apply to Cal");
    expect(text()).toContain("Another Mac is already applying this change");
    expect(store.list("tasks")).toHaveLength(0);
    expect(server.claimId).toBe("other");
  });

  test("isn't applied twice when the server couldn't be told, which is tried again", async () => {
    server.lose = "finalize";
    await open();
    await click("Apply to Cal");
    expect(store.list("tasks")).toHaveLength(1);
    expect(ui.toasts.get().toast?.action?.label).toBe("Try again");
    // The server did hear, but this Mac can't know that.
    await ui.act(async () => ui.toasts.get().toast?.action?.run());
    await settle();
    expect(server.calls.filter((call) => call === "finalize")).toHaveLength(2);
    await open();
    expect(text()).toContain("already applied");
    expect(store.list("tasks")).toHaveLength(1);
  });

  test("tells the server when it is opened again, if it couldn't before", async () => {
    await open();
    const tell = main.markRemoteProposalFinalized;
    main = { ...main, markRemoteProposalFinalized: () => Promise.reject({ code: "offline" }) };
    await click("Apply to Cal");
    expect(server.proposal?.status).toBe("pending");
    main = { ...main, markRemoteProposalFinalized: tell };
    await open();
    expect(text()).toContain("already applied");
    expect(server.proposal?.status).toBe("applied");
    expect(store.list("tasks")).toHaveLength(1);
  });

  test("gives the claim back when what it would change was edited meanwhile", async () => {
    const taskUuid = store.insert("tasks", { title: "Old", when: "inbox", position: 1 });
    server.proposal = propose([{ kind: "update_task", taskUuid, title: "New" }]);
    await open();
    // Too late for the sheet to work it out again.
    server.beforeAnswer = () => {
      server.beforeAnswer = () => {};
      store.update("tasks", taskUuid, { title: "Mine" });
    };
    await click("Apply to Cal");
    expect(text()).toContain("edited meanwhile");
    expect(store.get("tasks", taskUuid)?.title).toBe("Mine");
    expect(server.calls.at(-1)).toBe("release");
    expect(server.claimId).toBeUndefined();
    await click("Try again");
    await click("Apply to Cal");
    expect(store.get("tasks", taskUuid)?.title).toBe("New");
  });

  test("serializes a delayed release ahead of a reopened claim", async () => {
    const user = store.user ?? "u1";
    if (!store.user) store.setUser(user);
    const account = { user, generation: 1 };
    let finishRelease: () => void = () => {};
    let releaseStarted = false;
    const order: string[] = [];
    const manager = remoteProposals({
      store,
      session: {
        account: () => account,
        remoteProposal: async () => null,
        claimRemoteProposal: async (_id, claimId) => {
          order.push(`claim:${claimId}`);
          return "claimed";
        },
        releaseRemoteProposal: async (_id, claimId) => {
          order.push(`release-start:${claimId}`);
          releaseStarted = true;
          await new Promise<void>((resolve) => {
            finishRelease = resolve;
          });
          order.push(`release-end:${claimId}`);
          return true;
        },
        finalizeRemoteProposal: async () => false,
      },
    });
    expect(await manager.claimRemoteProposal(ID, account)).toBe("claimed");
    const releasing = manager.releaseRemoteProposal(ID, account);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(releaseStarted).toBe(true);
    // Re-claiming while release is still in flight must wait for release to finish first.
    const reclaiming = manager.claimRemoteProposal(ID, account);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order.filter((item) => item.startsWith("claim:"))).toHaveLength(1);
    finishRelease();
    await releasing;
    expect(await reclaiming).toBe("claimed");
    expect(order.map((item) => item.split(":")[0])).toEqual([
      "claim",
      "release-start",
      "release-end",
      "claim",
    ]);
  });

  test("says what a time the user asked for runs into, and keeps that time", async () => {
    server.proposal = propose(AT_THREE);
    events = [
      busy(15, "Design review"),
      busy(15, "Hidden meeting", { calendarId: "home" }),
      busy(15, "Free time", { busy: false }),
      busy(16, "Right after"),
    ];
    hiddenCalendars = ["home"];
    await open();
    const conflicts = document.querySelector('[aria-label="Calendar conflicts"]');
    expect(conflicts?.children).toHaveLength(1);
    expect(conflicts?.textContent).toMatch(/^Overlaps “Design review” on .*, 3–4 PM$/);
    await click("Apply to Cal");
    const [block] = store.list("time_blocks");
    expect(Date.parse(block?.start_at ?? "")).toBe(at(15).getTime());
  });

  test("says what a block moved to a fixed time runs into", async () => {
    const task_uuid = store.insert("tasks", { title: "Focus", when: "anytime", position: 1 });
    const blockUuid = store.insert("time_blocks", {
      task_uuid,
      start_at: at(9).toISOString(),
      end_at: at(10).toISOString(),
      time_zone: "America/Los_Angeles",
      source: "manual",
    });
    server.proposal = propose([{ kind: "move_block", blockUuid, start: at(15).toISOString() }]);
    events = [busy(9, "Where it was"), busy(15, "Design review")];
    await open();
    expect(text()).toContain("Overlaps “Design review”");
    expect(text()).not.toContain("Where it was");
  });

  test("goes back to the review when the calendar filled up unannounced", async () => {
    server.proposal = propose(AT_THREE);
    await open();
    expect(text()).not.toContain("Overlaps");
    events = [busy(15, "Surprise")];
    await click("Apply to Cal");
    expect(store.list("time_blocks")).toHaveLength(0);
    expect(store.isProposalApplied(ID)).toBe(false);
    expect(server.calls).toEqual(["fetch", "claim", "release"]);
    expect(server.claimId).toBeUndefined();
    expect(text()).toContain("Your calendar changed");
    expect(text()).toContain("Overlaps “Surprise”");
    // Seen now, it is the user's to accept.
    await click("Apply to Cal");
    expect(store.list("time_blocks")).toHaveLength(1);
    expect(server.proposal?.status).toBe("applied");
  });

  test("goes back to the review when the calendars can't be read any more", async () => {
    server.proposal = propose(AT_THREE);
    await open();
    expect(coverage()).toBe("full");
    access = "denied";
    await click("Apply to Cal");
    expect(store.list("time_blocks")).toHaveLength(0);
    expect(server.claimId).toBeUndefined();
    expect(coverage()).toBe("cal_only");
  });

  test("can't be applied while it is being worked out again", async () => {
    await open();
    expect(button("Apply to Cal")?.disabled).toBe(false);
    const gate = Promise.withResolvers<void>();
    reading = () => gate.promise;
    await ui.act(async () => {
      for (const listener of calendarChanged) listener();
    });
    expect(button("Apply to Cal")?.disabled).toBe(true);
    await click("Apply to Cal");
    expect(server.calls).toEqual(["fetch"]);
    gate.resolve();
    await settle();
    expect(button("Apply to Cal")?.disabled).toBe(false);
  });

  describe("when another account signs in", () => {
    const switchTo = (user: string) => {
      server.signIn(user);
      store.setUser(user);
      server.proposal = null;
      for (const listener of signedIn) listener();
    };

    test("takes the change off the screen", async () => {
      await open();
      await ui.act(async () => switchTo("b"));
      expect(button("Apply to Cal")).toBeUndefined();
      await settle();
      expect(text()).toContain("no such change on this account");
    });

    test("ignores an answer for the first one", async () => {
      server.beforeAnswer = () => {
        server.beforeAnswer = () => {};
        switchTo("b");
      };
      await open();
      expect(button("Apply to Cal")).toBeUndefined();
      expect(text()).toContain("no such change on this account");
    });

    test("writes nothing to its records, however late it came", async () => {
      server.proposal = propose(AT_THREE);
      await open();
      // Right after the claim, and again while the calendar is read for the last time.
      for (const when of ["claim", "calendar"] as const) {
        if (when === "claim")
          server.beforeAnswer = () => {
            server.beforeAnswer = () => {};
            switchTo("b");
          };
        else
          reading = async () => {
            if (server.calls.at(-1) !== "claim") return;
            reading = async () => {};
            switchTo("b");
          };
        await click("Apply to Cal");
        await settle();
        expect(store.user).toBe("b");
        for (const table of ["tasks", "time_blocks"] as const)
          expect(store.list(table)).toEqual([]);
        expect(store.pendingCount()).toBe(0);
        expect(store.isProposalApplied(ID)).toBe(false);
        expect(text()).toContain("no such change on this account");
        // Back to the first, with the change as it was.
        await ui.act(async () => switchTo("u"));
        server.proposal = propose(AT_THREE);
        await settle();
        await ui.act(async () => ui.openProposal(ID));
        await settle();
        expect(store.list("tasks")).toEqual([]);
      }
      // It can still be applied where it belongs.
      await click("Apply to Cal");
      expect(store.list("tasks")).toHaveLength(1);
    });
  });
});
