import { describe, expect, test } from "bun:test";
import type { McpScope } from "@cal/intents";
import { paletteOf } from "@cal/theme";
import { Window } from "happy-dom";
import { handleMcpMessage, type ProposalView, schedulePreviewHtml, UI_MIME_TYPE } from "../src";
import {
  ask,
  block,
  call,
  habit,
  la,
  local,
  MemoryBackend,
  request,
  serverFor,
  task,
} from "./helpers";

interface Contents {
  contents: { uri: string; mimeType: string; text: string; _meta?: object }[];
}
const read = async (backend: MemoryBackend, uri: string) => {
  const [content] = (await ask<Contents>(backend, "resources/read", { uri })).contents;
  if (!content) throw new Error(`${uri} is empty`);
  return content;
};
const readJson = async (backend: MemoryBackend, uri: string): Promise<Record<string, unknown>> =>
  JSON.parse((await read(backend, uri)).text);

describe("resources", () => {
  const backend = new MemoryBackend({
    tasks: [task("a", { when: "date", when_date: "2026-10-28" }), task("b")],
    time_blocks: [block("x", "a", "10:00", "11:00")],
    habits: [habit("run")],
  });

  test("are listed, with templates apart", async () => {
    const { resources } = await ask<{ resources: { uri: string }[] }>(backend, "resources/list");
    expect(resources.map(({ uri }) => uri)).toEqual([
      "cal://today",
      "cal://habits/summary",
      "ui://cal/schedule-preview",
    ]);
    const { resourceTemplates } = await ask<{ resourceTemplates: { uriTemplate: string }[] }>(
      backend,
      "resources/templates/list",
    );
    expect(resourceTemplates.map(({ uriTemplate }) => uriTemplate)).toEqual([
      "cal://tasks/{list}",
      "cal://proposals/{proposalId}",
    ]);
  });

  test("give today, a list and the habits", async () => {
    expect(await readJson(backend, "cal://today")).toMatchObject({
      date: "2026-10-28",
      schedule: { blocks: [{ uuid: "x" }] },
      tasks: { total: 1 },
      habits: { habits: [{ uuid: "run" }] },
    });
    expect(await readJson(backend, "cal://tasks/anytime")).toMatchObject({ total: 2 });
    expect(await readJson(backend, "cal://habits/summary")).toMatchObject({ today: "2026-10-28" });
  });

  test("follow a proposal through to applied, without its internals", async () => {
    const { proposalId } = await call<ProposalView>(backend, "propose_changes", {
      intents: [{ kind: "complete_task", taskUuid: "b" }],
      idempotencyKey: "secret-key",
    });
    const uri = `cal://proposals/${proposalId}`;
    expect(await readJson(backend, uri)).toMatchObject({ proposalId, status: "pending" });
    expect((await read(backend, uri)).text).not.toMatch(
      /precondition|fingerprint|requestHash|secret-key/i,
    );
    await call(backend, "commit_proposal", { proposalId });
    expect(await readJson(backend, uri)).toMatchObject({ status: "applied" });
  });

  test("are refused without their scopes, or when there is none", async () => {
    const server = serverFor(backend);
    const fail = async (uri: string, scopes?: McpScope[]) => {
      const message = request("resources/read", { uri });
      const response = await handleMcpMessage(server, message, scopes ? { scopes } : local);
      return response && "error" in response ? response.error : undefined;
    };
    expect((await fail("cal://today", ["tasks:read"]))?.data).toMatchObject({
      missingScopes: ["schedule:read", "habits:read"],
    });
    expect((await fail("cal://tasks/all", ["habits:read"]))?.code).toBe(-32010);
    expect((await fail("cal://habits/summary", ["tasks:read"]))?.code).toBe(-32010);
    expect((await fail("cal://proposals/prop_x", ["tasks:read"]))?.code).toBe(-32010);
    for (const uri of ["cal://tasks/logbook", "cal://proposals/prop_x", "file:///etc/passwd"])
      expect((await fail(uri))?.code).toBe(-32002);
    expect(await fail("ui://cal/schedule-preview", [])).toBeUndefined();
  });

  test("show a proposal only to those who could have previewed it", async () => {
    const plans = new MemoryBackend({ tasks: [task("a", { title: "Secret" })] });
    const { proposalId } = await call<ProposalView>(plans, "propose_schedule", {
      taskUuids: ["a"],
    });
    const message = request("resources/read", { uri: `cal://proposals/${proposalId}` });
    const ask = (scopes: McpScope[]) => handleMcpMessage(serverFor(plans), message, { scopes });
    const denied = await ask(["proposals:create"]);
    expect(denied).toMatchObject({
      error: {
        code: -32010,
        data: {
          requiredScopes: ["proposals:create", "schedule:read", "tasks:read"],
          missingScopes: ["schedule:read", "tasks:read"],
        },
      },
    });
    expect(JSON.stringify(denied)).not.toContain("Secret");
    expect(await ask(["proposals:create", "schedule:read"])).toMatchObject({
      error: { data: { missingScopes: ["tasks:read"] } },
    });
    expect(await ask(["proposals:create", "schedule:read", "tasks:read"])).toHaveProperty("result");
  });
});

describe("the schedule preview", () => {
  const html = schedulePreviewHtml();
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";

  test("is one self-contained page in Cal's colors", async () => {
    const content = await read(new MemoryBackend(), "ui://cal/schedule-preview");
    expect(content).toMatchObject({ mimeType: UI_MIME_TYPE, text: html });
    expect(UI_MIME_TYPE).toBe("text/html;profile=mcp-app");
    expect(html).toStartWith("<!doctype html>");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toMatch(/https?:|<link|<img|@import|url\(/);
    for (const palette of [paletteOf("daylight", "blue"), paletteOf("charcoal", "blue")])
      for (const token of ["canvas", "ink", "accent-solid"] as const)
        expect(html).toContain(`--cal-${token}:${palette[token]}`);
    expect(html).toContain("prefers-color-scheme:dark");
    for (const [, token] of html.matchAll(/var\((--cal-[a-z0-9-]+)\)/g))
      expect(html).toContain(`${token}:#`);
  });

  test("has no way to turn text into markup or code", () => {
    expect(script).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|DOMParser|createContextualFragment|srcdoc|\beval\b|new Function|setAttribute/,
    );
  });

  interface Message {
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
  }

  // The page in a stand-in host that records what it is sent.
  async function open(webCrypto: object = crypto, origin = "null") {
    const { document } = new Window();
    document.body.innerHTML = /<body>([\s\S]*?)<script>/.exec(html)?.[1] ?? "";
    const sent: Message[] = [];
    const targets: string[] = [];
    const host = {
      postMessage: (message: Message, target: string) => {
        sent.push(message);
        targets.push(target);
      },
    };
    let listener = (_event: { source: unknown; origin?: string; data: unknown }) => {};
    const view = {
      parent: host,
      addEventListener: (_type: string, added: typeof listener) => {
        listener = added;
      },
    };
    const run = new Function("window", "document", "ResizeObserver", "crypto", script);
    run(view, document, undefined, webCrypto);
    const say = async (data: object, source: unknown = host, from = origin) => {
      listener({ source, origin: from, data: { jsonrpc: "2.0", ...data } });
      await Bun.sleep(0);
    };
    await say({ id: sent[0]?.id, result: { hostContext: { theme: "dark" } } });
    const show = (proposal: object, source?: unknown) =>
      say(
        { method: "ui/notifications/tool-result", params: { structuredContent: proposal } },
        source,
      );
    const text = (selector: string) => document.querySelector(selector)?.textContent ?? "";
    const press = () => document.querySelector("button")?.click();
    return { document, sent, targets, say, show, text, press };
  }

  const proposal = {
    proposalId: "prop_1",
    label: "Schedule To-Dos",
    status: "pending",
    coverage: { level: "full" },
    reviewTimeZone: "America/Los_Angeles",
    diff: [
      {
        action: "moved",
        kind: "block",
        title: "<img src=x onerror=alert(1)>",
        summary: "Move it",
        day: "2026-10-29",
        start: la("14:00", 29),
        end: la("15:00", 29),
        from: { start: la("10:00"), end: la("11:00") },
        reason: "Due Friday",
      },
      {
        action: "removed",
        kind: "block",
        title: "Old",
        summary: "Remove it",
        day: "2026-10-28",
        start: la("09:00"),
        end: la("10:00"),
      },
    ],
    risks: [{ deadline: "2026-10-30", workMin: 90, freeMin: 30, titles: ["Report"] }],
    unplaced: [{ title: "Taxes", remainingMin: 60, reason: "No free time" }],
    requiresLocalFinalization: false,
  };

  const applied = (proposalId: string) => ({
    isError: false,
    structuredContent: { proposalId, status: "applied" },
  });

  test("greets its host, then shows the plan by day, as text", async () => {
    const { document, sent, show, text } = await open();
    expect(sent.map((message) => message.method)).toEqual([
      "ui/initialize",
      "ui/notifications/initialized",
    ]);
    expect(document.documentElement.dataset.theme).toBe("dark");
    await show(proposal);
    expect(text("#coverage")).toBe("Full calendar");
    expect(text("#zone")).toBe("Times in America/Los Angeles");
    expect([...document.querySelectorAll("h2")].map((each) => each.textContent)).toEqual([
      "Wednesday, Oct 28",
      "Thursday, Oct 29",
      "Needs attention",
    ]);
    expect(document.querySelector("img")).toBeNull();
    expect(text('[data-action="moved"] .name')).toBe("<img src=x onerror=alert(1)>");
    expect(text('[data-action="moved"]')).toContain("Due Friday");
    expect(text("#changes")).toContain("Taxes");
    expect(text("button")).toBe("Apply Changes");
  });

  test("applies through the host, with one key however often it is pressed", async () => {
    const { sent, say, show, text, press } = await open();
    await show(proposal);
    press();
    const first = sent.at(-1);
    expect(first).toMatchObject({
      method: "tools/call",
      params: { name: "commit_proposal", arguments: { proposalId: "prop_1" } },
    });
    const failed = { isError: true, structuredContent: { error: { message: "Try later" } } };
    await say({ id: first?.id, result: failed });
    expect(text("#status")).toBe("Try later");
    press();
    expect(sent.at(-1)?.params).toEqual(first?.params);
    await say({ id: sent.at(-1)?.id, result: applied("prop_1") });
    expect(text("#status")).toBe("Applied");
    expect(text("#actions")).toBe("");
  });

  test("makes its key without randomUUID, which insecure frames lack", async () => {
    const getRandomValues = (bytes: Uint8Array<ArrayBuffer>) => crypto.getRandomValues(bytes);
    const { sent, show, press } = await open({ getRandomValues });
    await show(proposal);
    press();
    expect(sent.at(-1)?.params).toMatchObject({
      arguments: { idempotencyKey: expect.stringMatching(/^preview-[0-9a-f]{32}$/) },
    });
  });

  test("a late answer about one proposal says nothing about the next", async () => {
    const { document, sent, say, show, text, press } = await open();
    const failed = { isError: true, structuredContent: { error: { message: "Try later" } } };
    for (const result of [applied("prop_1"), failed]) {
      await show(proposal);
      press();
      const first = sent.at(-1);
      await show({ ...proposal, proposalId: "prop_2" });
      await say({ id: first?.id, result });
      expect(text("#status")).toBe("");
      expect(text("button")).toBe("Apply Changes");
      expect(document.querySelector("button")?.disabled).toBe(false);
    }
    press();
    expect(sent.at(-1)?.params).toMatchObject({ arguments: { proposalId: "prop_2" } });
  });

  test("sends a partly blind plan to the Mac, and only there", async () => {
    const { sent, show, text, press } = await open();
    const partial = {
      ...proposal,
      coverage: { level: "cal_only" },
      requiresLocalFinalization: true,
    };
    await show({ ...partial, deepLink: "dev.aritra.cal://proposal/prop_1" });
    expect(text("#coverage")).toBe("Cal blocks only");
    expect(text("button")).toBe("Open in Cal Desktop to Finalize");
    press();
    expect(sent.at(-1)).toMatchObject({
      method: "ui/open-link",
      params: { url: "dev.aritra.cal://proposal/prop_1" },
    });
    const before = sent.length;
    for (const deepLink of [
      "javascript:alert(1)",
      "dev.aritra.cal://proposal/",
      "dev.aritra.cal://proposal/other",
      "dev.aritra.cal://proposal/prop_1/../../settings",
      "dev.aritra.cal://proposal/prop_1?x=1",
      "devxaritra.cal://proposal/prop_1",
      `dev.aritra.cal://proposal/prop_${"a".repeat(101)}`,
    ]) {
      await show({ ...partial, deepLink });
      press();
      expect(sent).toHaveLength(before);
      expect(text("#status")).toStartWith("Couldn't open Cal.");
    }
  });

  test("a partly blind plan made on the Mac says what to do, with no dead button", async () => {
    const { document, show, text } = await open();
    for (const level of ["cal_only", "partial"]) {
      await show({ ...proposal, coverage: { level }, requiresLocalFinalization: true });
      expect(document.querySelector("button")).toBeNull();
      expect(text("#status")).toContain("Grant Calendar access in Cal");
      expect(text("#status")).toContain("propose again");
    }
    await show({ ...proposal, proposalId: "prop_2" });
    expect(text("button")).toBe("Apply Changes");
  });

  test("a result that can't all be shown leaves nothing to press", async () => {
    const [entry] = proposal.diff;
    const broken: object[] = [
      { ...proposal, diff: [null] },
      { ...proposal, diff: [{ ...entry, end: undefined }] },
      { ...proposal, diff: [{ ...entry, day: undefined }] },
      { ...proposal, diff: [{ ...entry, day: "2026-10-31" }] },
      { ...proposal, diff: [{ ...entry, from: undefined }] },
      { ...proposal, diff: [{ ...entry, start: "soon" }] },
      { ...proposal, diff: undefined },
      { ...proposal, proposalId: "other" },
      { ...proposal, risks: [null] },
      { ...proposal, unplaced: [{}] },
      { ...proposal, coverage: null },
      { ...proposal, reviewTimeZone: undefined },
      { ...proposal, requiresLocalFinalization: undefined },
      {},
    ];
    for (const next of broken) {
      const { document, sent, show, text } = await open();
      await show(proposal);
      const old = document.querySelector("button");
      await show({ proposalId: "prop_2", ...next });
      expect(document.querySelector("button")).toBeNull();
      expect(text("#changes")).toBe("");
      expect(text("#status")).toStartWith("Couldn't show this plan.");
      // Even a press already on its way does nothing.
      const before = sent.length;
      old?.click();
      expect(sent).toHaveLength(before);
      await show(proposal);
      expect(text("button")).toBe("Apply Changes");
    }
  });

  test("a cancellation or an error takes the last plan away", async () => {
    const { document, sent, say, show, text } = await open();
    const failed = { isError: true, structuredContent: { error: { message: "No such to-do" } } };
    for (const [message, status] of [
      [{ method: "ui/notifications/tool-cancelled", params: {} }, "Canceled"],
      [{ method: "ui/notifications/tool-result", params: failed }, "No such to-do"],
    ] as const) {
      await show(proposal);
      const old = document.querySelector("button");
      const before = sent.length;
      await say(message);
      expect([text("#actions"), text("#changes"), text("#status")]).toEqual(["", "", status]);
      old?.click();
      expect(sent).toHaveLength(before);
    }
  });

  test("says Applied only for a receipt that says so, for this plan", async () => {
    const { sent, say, show, text, press } = await open();
    await show(proposal);
    for (const result of [
      undefined,
      {},
      { isError: false },
      { structuredContent: { status: "applied" } },
      { structuredContent: { status: "pending", proposalId: "prop_1" } },
      applied("prop_2"),
    ]) {
      press();
      await say({ id: sent.at(-1)?.id, result });
      expect(text("#status")).toStartWith("Couldn't confirm");
      expect(text("button")).toBe("Apply Changes");
    }
    press();
    await say({ id: sent.at(-1)?.id, result: applied("prop_1") });
    expect(text("#status")).toBe("Applied");
  });

  test("a button applies the plan it was shown with, whatever becomes of the data", async () => {
    const { sent, show, press } = await open();
    const shown = { ...proposal };
    await show(shown);
    shown.proposalId = "prop_2";
    press();
    expect(sent.at(-1)?.params).toMatchObject({ arguments: { proposalId: "prop_1" } });
  });

  test("keeps to its host's origin once it has one", async () => {
    const { sent, targets, say, show, text, press } = await open(crypto, "https://host.test");
    // The greeting goes out before the origin is known.
    expect(targets).toEqual(["*", "https://host.test"]);
    const result = { structuredContent: proposal };
    const message = { method: "ui/notifications/tool-result", params: result };
    for (const from of ["https://evil.test", "null"]) {
      await say(message, undefined, from);
      expect(text("#changes")).toBe("");
    }
    await show(proposal);
    press();
    expect(sent.at(-1)?.method).toBe("tools/call");
    expect(targets.at(-1)).toBe("https://host.test");
    // A sandboxed host has none to keep to.
    const sandboxed = await open();
    await sandboxed.show(proposal);
    sandboxed.press();
    expect(new Set(sandboxed.targets)).toEqual(new Set(["*"]));
  });

  test("shows a real proposal", async () => {
    const backend = new MemoryBackend({
      tasks: [task("a", { title: "Write", estimate_min: 60, deadline: "2026-10-28" })],
      time_blocks: [block("x", "a", "10:00", "11:00"), block("y", "a", "12:00", "13:00")],
      habits: [habit("run")],
    });
    const made = await call<ProposalView>(backend, "propose_changes", {
      intents: [
        { kind: "move_block", blockUuid: "x", start: "2026-10-28T14:00" },
        { kind: "delete_block", blockUuid: "y" },
        { kind: "create_task", title: "Huge", estimateMin: 5000, tempId: "h" },
        { kind: "schedule_plan", taskUuids: ["h"], horizonDays: 1 },
        { kind: "log_habit", habitUuid: "run", date: "2026-10-28" },
      ],
    });
    expect(made.unplaced).toHaveLength(1);
    const { document, show, text } = await open();
    await show(made);
    expect(text("button")).toBe("Apply Changes");
    expect(document.querySelectorAll("li")).toHaveLength(made.diff.length + 1);
  });

  test("listens only to its host", async () => {
    const { show, text } = await open();
    await show(proposal, {});
    expect(text("#changes")).toBe("");
  });
});
