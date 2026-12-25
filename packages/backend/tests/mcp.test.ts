import { describe, expect, test } from "bun:test";
import type { McpScope } from "@cal/intents";
import { api, internal } from "../convex/_generated/api";
import { oauthConfig, REMOTE_SCOPES } from "../convex/oauth/config";
import { mintAccessToken } from "../convex/oauth/verify";
import { applySyncOps, type SyncOp } from "../convex/syncApply";
import { type Deployment, deployment, SITE, type User } from "./remote";

/* Remote MCP as an assistant meets it: POSTs to /mcp with a token, over a real sync backend. */

const METADATA = `${SITE}/.well-known/oauth-protected-resource/mcp`;
const LATEST = "2026-07-28";
type Json = Record<string, unknown>;

const put = (table: SyncOp["table"], id: string, data: SyncOp["data"]): SyncOp => ({
  op: "PUT",
  table,
  id,
  data: { created_at: 1, updated_at: 1, ...data },
});
const task = (id: string, data: SyncOp["data"] = {}) =>
  put("tasks", id, { title: id, position: 0, when: "anytime", ...data });

async function tokenFor({ userId: ownerId }: User, scopes: readonly string[] = REMOTE_SCOPES) {
  const config = await oauthConfig();
  if (!config) throw new Error("Not configured");
  return mintAccessToken(config, { ownerId, clientId: "https://claude.ai/client", scopes });
}

/** Sends one request as 2026-07-28 wants it. */
async function send(
  { t }: Deployment,
  token: string | undefined,
  method: string,
  params: Json = {},
  headers: Record<string, string> = {},
) {
  const name = params.name ?? params.uri;
  const response = await t.fetch("/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Mcp-Protocol-Version": LATEST,
      "Mcp-Method": method,
      ...(typeof name === "string" && { "Mcp-Name": name }),
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": LATEST,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  return response;
}

/** A tool's data, or `{ error }` when it refused. */
async function call(d: Deployment, token: string, name: string, args: Json = {}) {
  const response = await send(d, token, "tools/call", { name, arguments: args });
  const body = await response.json();
  if (!body.result) throw new Error(JSON.stringify(body));
  const data: Json & { proposalId: string; taskUuid: string } = body.result.structuredContent;
  return data;
}

async function setup(...ops: SyncOp[]) {
  const d = deployment();
  const user = await d.signUp("ana");
  const zone = put("settings", "zone", {
    key: "primaryZone",
    value: JSON.stringify("America/Los_Angeles"),
  });
  await user.upload("mac", zone, ...ops);
  return { d, user, token: await tokenFor(user) };
}
const seqOf = async (user: User) => (await user.pull()).seq;

describe("the endpoint", () => {
  test("GET and DELETE are not allowed", async () => {
    const { t } = deployment();
    for (const method of ["GET", "DELETE"]) {
      const response = await t.fetch("/mcp", { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
  });

  test("without a good token, says where to get one", async () => {
    const { d, token } = await setup();
    for (const bad of [undefined, "nonsense", `${token.slice(0, -4)}AAAA`]) {
      const response = await send(d, bad, "tools/list");
      expect(response.status).toBe(401);
      expect(response.headers.get("WWW-Authenticate")).toBe(
        `Bearer resource_metadata="${METADATA}"`,
      );
    }
  });

  test("a scope the token lacks is a 403 that names it", async () => {
    const { d, user } = await setup(task("t1"));
    const token = await tokenFor(user, ["habits:read"]);
    const response = await send(d, token, "tools/call", { name: "list_tasks", arguments: {} });
    expect(response.status).toBe(403);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="tasks:read"');
    expect(challenge).toContain(`resource_metadata="${METADATA}"`);
  });

  test("speaks 2026-07-28 and 2025-11-25, without sessions", async () => {
    const { d, token } = await setup();
    const discover = await send(d, token, "server/discover");
    expect(discover.status).toBe(200);
    expect(discover.headers.get("Mcp-Protocol-Version")).toBe(LATEST);
    expect((await discover.json()).result.protocolVersion).toBe(LATEST);

    const initialize = await d.t.fetch("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "x", version: "1" },
        },
      }),
    });
    expect((await initialize.json()).result.protocolVersion).toBe("2025-11-25");
    expect(initialize.headers.has("Mcp-Session-Id")).toBe(false);
  });

  test("web pages from elsewhere are refused", async () => {
    const { d, token } = await setup();
    const from = (Origin: string) => send(d, token, "tools/list", {}, { Origin });
    expect((await from("https://evil.com")).status).toBe(403);
    expect((await from("https://claude.ai")).status).toBe(200);
  });
});

describe("writes", () => {
  test("reach every device through sync:pull, stamped by the server", async () => {
    const { d, user, token } = await setup(task("t1", { title: "Draft", notes: "Mine" }));
    const before = await seqOf(user);
    const edited = await call(d, token, "upsert_task", { taskUuid: "t1", title: "Final" });
    expect(edited).toMatchObject({ taskUuid: "t1", status: "applied" });
    const added = await call(d, token, "upsert_task", { title: "New one" });

    const { changes } = await user.pull(before);
    expect(changes.map(({ row }) => row)).toMatchObject([
      { uuid: "t1", title: "Final", notes: "Mine", created_at: 1 },
      { uuid: added.taskUuid, title: "New one" },
    ]);
    for (const { row } of changes) {
      expect(row?.updated_at).toBeGreaterThan(Date.now() - 60_000);
      expect(row).not.toHaveProperty("owner_id");
    }
  });

  test("win over a device whose clock is fast, and lose to its next edit", async () => {
    const ahead = Date.now() + 120_000;
    const { d, user, token } = await setup(task("t1", { title: "Fast", updated_at: ahead }));
    await call(d, token, "upsert_task", { taskUuid: "t1", title: "Approved" });
    const title = async () =>
      (await user.pull()).changes.flatMap(({ uuid, row }) =>
        uuid === "t1" && row && "title" in row ? [row.title, row.updated_at] : [],
      );
    expect(await title()).toEqual(["Approved", ahead + 1]);
    // The device's older write, sent again, changes nothing.
    await user.upload("mac", task("t1", { title: "Fast", updated_at: ahead }));
    expect(await title()).toEqual(["Approved", ahead + 1]);
    const patch = { title: "Later", updated_at: ahead + 2 };
    await user.upload("mac", { op: "PATCH", table: "tasks", id: "t1", data: patch });
    expect(await title()).toEqual(["Later", ahead + 2]);
  });

  test("a deletion leaves a tombstone for devices", async () => {
    const { d, user, token } = await setup(task("t1"));
    const before = await seqOf(user);
    const { proposalId } = await call(d, token, "propose_changes", {
      intents: [{ kind: "delete_task", taskUuid: "t1" }],
    });
    await call(d, token, "commit_proposal", { proposalId });
    expect((await user.pull(before)).changes).toMatchObject([
      { table: "tasks", uuid: "t1", row: null },
    ]);
  });

  test("never touch meeting notes", async () => {
    const { d, user } = await setup();
    const write = d.t.run((ctx) =>
      applySyncOps(
        ctx,
        user.userId,
        "remote_mcp",
        [{ op: "DELETE", table: "meeting_notes", id: "m" }],
        {
          clockFloor: true,
        },
      ),
    );
    await expect(write).rejects.toThrow("read-only");
  });

  test("a retry with the same key happens once", async () => {
    const { d, user, token } = await setup();
    const args = { title: "Once", idempotencyKey: "k1" };
    const [first, again] = [
      await call(d, token, "upsert_task", args),
      await call(d, token, "upsert_task", args),
    ];
    expect(again.taskUuid).toBe(first.taskUuid);
    expect((await user.pull()).changes.filter(({ table }) => table === "tasks")).toHaveLength(1);
    const other = await call(d, token, "upsert_task", { ...args, title: "Twice" });
    expect(other.error).toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  });
});

describe("proposals", () => {
  const propose = (d: Deployment, token: string, ...intents: Json[]) =>
    call(d, token, "propose_changes", { intents });

  test("change nothing until committed, and then only once", async () => {
    const { d, user, token } = await setup(task("t1"));
    const before = await seqOf(user);
    const { proposalId } = await propose(d, token, { kind: "complete_task", taskUuid: "t1" });
    expect(await seqOf(user)).toBe(before);
    const receipt = await call(d, token, "commit_proposal", { proposalId });
    expect(receipt).toMatchObject({ status: "applied" });
    expect((await call(d, token, "commit_proposal", { proposalId })).error).toMatchObject({
      code: "PROPOSAL_ALREADY_APPLIED",
    });
  });

  test("go stale when a device edits what they are about, even keeping its stamp", async () => {
    const edits: SyncOp["data"][] = [
      { title: "Edited", updated_at: 50 },
      // A field merged from another device, older than the record's own stamp.
      { notes: "Merged", updated_at: 1 },
    ];
    for (const data of edits) {
      const { d, user, token } = await setup(task("t1"));
      const { proposalId } = await propose(d, token, { kind: "complete_task", taskUuid: "t1" });
      await user.upload("phone", { op: "PATCH", table: "tasks", id: "t1", data });
      const before = await seqOf(user);
      for (let i = 0; i < 2; i++)
        expect((await call(d, token, "commit_proposal", { proposalId })).error).toMatchObject({
          code: "PROPOSAL_STALE",
        });
      expect(await seqOf(user)).toBe(before);
    }
  });

  test("go stale when a row joins a set they counted on", async () => {
    const { d, user, token } = await setup(task("t1"));
    const { proposalId } = await propose(d, token, { kind: "delete_task", taskUuid: "t1" });
    const block = put("time_blocks", "b1", {
      task_uuid: "t1",
      start_at: "2030-01-07T09:00:00-08:00",
      end_at: "2030-01-07T10:00:00-08:00",
      time_zone: "America/Los_Angeles",
      source: "manual",
    });
    await user.upload("phone", block);
    expect((await call(d, token, "commit_proposal", { proposalId })).error).toMatchObject({
      code: "PROPOSAL_STALE",
    });
  });

  test("block times need the Mac, or a yes to clashes", async () => {
    const { d, user, token } = await setup(task("t1", { estimate_min: 30 }));
    const plan = await call(d, token, "propose_schedule", { taskUuids: ["t1"] });
    expect(plan).toMatchObject({
      coverage: { level: "cal_only" },
      requiresLocalFinalization: true,
      reviewTimeZone: "America/Los_Angeles",
    });
    const { proposalId } = plan;
    const deepLink = `dev.aritra.cal://proposal/${proposalId}`;
    expect(plan.deepLink).toBe(deepLink);
    expect((await call(d, token, "commit_proposal", { proposalId })).error).toMatchObject({
      code: "LOCAL_FINALIZATION_REQUIRED",
      deepLink,
    });
    const before = await seqOf(user);
    const args = { proposalId, allowPartialCoverage: true };
    expect(await call(d, token, "commit_proposal", args)).toMatchObject({ status: "applied" });
    const { changes } = await user.pull(before);
    expect(changes.length).toBeGreaterThan(0);
    expect(changes[0]).toMatchObject({ table: "time_blocks", row: { task_uuid: "t1" } });
  });

  test("expire, and are cleared an hour after; applied ones are kept", async () => {
    const { d, token } = await setup(task("t1"));
    const old = await propose(d, token, { kind: "complete_task", taskUuid: "t1" });
    await call(d, token, "upsert_task", { title: "Applied" });
    const age = (ms: number) =>
      d.t.run(async (ctx) => {
        const row = await ctx.db
          .query("mcp_proposals")
          .withIndex("by_proposal_id", (q) => q.eq("proposal_id", old.proposalId))
          .unique();
        if (row) await ctx.db.patch(row._id, { expires_at: Date.now() - ms });
      });
    const commit = async () =>
      (await call(d, token, "commit_proposal", { proposalId: old.proposalId })).error;
    await age(1_000);
    expect(await commit()).toMatchObject({ code: "PROPOSAL_EXPIRED" });
    expect(await d.t.mutation(internal.mcp.store.cleanupExpired, {})).toBe(0);
    await age(2 * 3_600_000);
    expect(await d.t.mutation(internal.mcp.store.cleanupExpired, {})).toBe(1);
    expect(await commit()).toMatchObject({ code: "PROPOSAL_NOT_FOUND" });
    expect(await d.t.run((ctx) => ctx.db.query("mcp_proposals").collect())).toHaveLength(1);
  });

  test("are finished on the owner's Mac, and then can't be committed here", async () => {
    const { d, user, token } = await setup(task("t1", { estimate_min: 30 }));
    const other = await d.signUp("ben");
    const { proposalId } = await call(d, token, "propose_schedule", { taskUuids: ["t1"] });
    const get = (who: Pick<User, "client">) =>
      who.client.query(api.mcp.getPendingProposal, { proposalId });
    const args = { proposalId, claimId: "mac" };
    const claim = (who: Pick<User, "client">) =>
      who.client.mutation(api.mcp.claimProposalFinalization, args);
    const finish = (who: Pick<User, "client">) =>
      who.client.mutation(api.mcp.markProposalFinalized, args);

    expect(JSON.parse((await get(user)) ?? "null")).toMatchObject({
      proposalId,
      ownerId: user.userId,
      status: "pending",
      intents: [{ kind: "schedule_plan", taskUuids: ["t1"] }],
    });
    expect(await get(other)).toBeNull();
    expect(await claim(other)).toBe("not_found");
    expect(await finish(other)).toBe(false);
    await expect(d.t.query(api.mcp.getPendingProposal, { proposalId })).rejects.toThrow(
      "NOT_AUTHENTICATED",
    );
    for (const mutation of [
      api.mcp.claimProposalFinalization,
      api.mcp.releaseProposalClaim,
      api.mcp.markProposalFinalized,
    ])
      await expect(d.t.mutation(mutation, args)).rejects.toThrow("NOT_AUTHENTICATED");

    // Nothing is finished that wasn't claimed.
    expect(await finish(user)).toBe(false);
    expect(await claim(user)).toBe("claimed");
    expect(await finish(user)).toBe(true);
    const commit = { proposalId, allowPartialCoverage: true };
    expect((await call(d, token, "commit_proposal", commit)).error).toMatchObject({
      code: "PROPOSAL_ALREADY_APPLIED",
    });
  });
});

describe("a Mac's claim on a proposal", () => {
  async function claimable() {
    const { d, user, token } = await setup(task("t1"));
    const { proposalId } = await call(d, token, "propose_changes", {
      intents: [{ kind: "complete_task", taskUuid: "t1" }],
    });
    const on =
      (
        mutation:
          | typeof api.mcp.claimProposalFinalization
          | typeof api.mcp.releaseProposalClaim
          | typeof api.mcp.markProposalFinalized,
      ) =>
      (claimId: string) =>
        user.client.mutation(mutation, { proposalId, claimId });
    return {
      d,
      user,
      claim: on(api.mcp.claimProposalFinalization),
      release: on(api.mcp.releaseProposalClaim),
      finalize: on(api.mcp.markProposalFinalized),
      commit: () => call(d, token, "commit_proposal", { proposalId }),
      age: (ms: number) =>
        d.t.run(async (ctx) => {
          const row = await ctx.db.query("mcp_proposals").first();
          const expires_at = Date.now() - ms;
          if (row) await ctx.db.patch(row._id, { expires_at, claim_expires_at: expires_at });
        }),
    };
  }
  const CLAIMED = { code: "PROPOSAL_ALREADY_CLAIMED" };

  test("keeps the assistant from applying it, until it is given back", async () => {
    const { user, claim, release, commit } = await claimable();
    const before = await seqOf(user);
    expect(await claim("a")).toBe("claimed");
    expect((await commit()).error).toMatchObject(CLAIMED);
    expect(await seqOf(user)).toBe(before);
    // Only by the Mac that has it.
    expect(await release("b")).toBe(false);
    expect((await commit()).error).toMatchObject(CLAIMED);
    expect(await release("a")).toBe(true);
    expect(await commit()).toMatchObject({ status: "applied" });
    expect(await claim("a")).toBe("already_applied");
  });

  test("and the assistant's commit, asked for at once, can't both win", async () => {
    const { user, claim, commit } = await claimable();
    const before = await seqOf(user);
    const [claimed, committed] = await Promise.all([claim("a"), commit()]);
    const applied = committed.status === "applied";
    expect(claimed).toBe(applied ? "already_applied" : "claimed");
    if (!applied) expect(committed.error).toMatchObject(CLAIMED);
    expect((await seqOf(user)) > before).toBe(applied);
  });

  test("keeps another Mac off, and is the same when asked for again", async () => {
    const { claim, finalize } = await claimable();
    expect(await claim("a")).toBe("claimed");
    expect(await claim("a")).toBe("claimed");
    expect(await claim("b")).toBe("already_claimed");
    expect(await finalize("b")).toBe(false);
    expect(await finalize("a")).toBe(true);
    expect(await claim("b")).toBe("already_applied");
  });

  test("can be reported again when the answer was lost, even after it ran out", async () => {
    const { claim, finalize, commit, age } = await claimable();
    await claim("a");
    await age(1_000);
    // No one else gets it in the meantime.
    expect(await claim("b")).toBe("expired");
    expect((await commit()).error).toMatchObject({ code: "PROPOSAL_EXPIRED" });
    expect(await finalize("a")).toBe(true);
    expect(await finalize("a")).toBe(true);
    expect(await finalize("b")).toBe(false);
  });

  test("lasts as long as the proposal can be applied", async () => {
    const { d, claim } = await claimable();
    await claim("a");
    const row = await d.t.run((ctx) => ctx.db.query("mcp_proposals").first());
    expect(row).toMatchObject({ claim_id: "a", claim_expires_at: row?.expires_at });
    expect(row?.claimed_at).toBeNumber();
  });
});

describe("the hourly cleanup of proposals", () => {
  // Expired proposals, each with `size` bytes of JSON.
  async function expired(count: number, size: number) {
    const d = deployment();
    const { userId } = await d.signUp("ana");
    for (let i = 0; i < count; i++)
      await d.t.run(async (ctx) => {
        await ctx.db.insert("mcp_proposals", {
          proposal_id: `prop_${i}`,
          owner_id: userId,
          status: "expired",
          expires_at: 1,
          request_hash: "",
          proposal_json: "x".repeat(size),
          view_json: "",
          created_at: 1,
        });
      });
    const left = async () =>
      (await d.t.run((ctx) => ctx.db.query("mcp_proposals").collect())).length;
    // Lets the runs it scheduled finish, one after another.
    const settle = async () => {
      for (let i = 0; i < 50 && (await left()) > 0; i++) {
        await Bun.sleep(1);
        await d.t.finishInProgressScheduledFunctions();
      }
    };
    return { d, left, settle };
  }
  const clean = (d: Deployment) => d.t.mutation(internal.mcp.store.cleanupExpired, {});

  test("goes on until all are gone, a few at a time", async () => {
    const { d, left, settle } = await expired(25, 10);
    expect(await clean(d)).toBe(10);
    await settle();
    expect(await left()).toBe(0);
  });

  test("takes fewer of the largest ones, by their bytes", async () => {
    const { d, left, settle } = await expired(12, 900 * 1024);
    // Four are 3.5 MiB, and a fifth would be over 4.
    expect(await clean(d)).toBe(4);
    await settle();
    expect(await left()).toBe(0);
  });
});

describe("tenants", () => {
  test("one user's assistant finds nothing of another's", async () => {
    const { d, user, token } = await setup(
      task("t1", { title: "Ana's secret" }),
      put("meeting_notes", "m1", { title: "Ana's 1:1", meeting_started_at: 5, markdown: "Raise" }),
    );
    const { proposalId } = await call(d, token, "propose_changes", {
      intents: [{ kind: "complete_task", taskUuid: "t1" }],
      idempotencyKey: "same",
    });
    const ben = await d.signUp("ben");
    const bens = await tokenFor(ben);

    expect(await call(d, bens, "list_tasks")).toMatchObject({ tasks: [] });
    expect(await call(d, bens, "list_meeting_notes")).toMatchObject({ meetings: [] });
    expect((await call(d, bens, "get_meeting_notes", { meetingId: "m1" })).error).toMatchObject({
      code: "NOT_FOUND",
    });
    const change = { taskUuid: "t1", title: "Hacked" };
    expect((await call(d, bens, "upsert_task", change)).error).toMatchObject({
      code: "INVALID_INPUT",
    });
    expect((await call(d, bens, "commit_proposal", { proposalId })).error).toMatchObject({
      code: "PROPOSAL_NOT_FOUND",
    });
    const read = await send(d, bens, "resources/read", { uri: `cal://proposals/${proposalId}` });
    expect(JSON.stringify(await read.json())).toContain("Resource not found");
    // The same key is another request of another user.
    const own = await call(d, bens, "upsert_task", { title: "Ben's", idempotencyKey: "same" });
    expect(own).toMatchObject({ status: "applied" });

    expect((await user.pull()).changes.map(({ uuid }) => uuid)).not.toContain(own.taskUuid);
    expect(await call(d, token, "commit_proposal", { proposalId })).toMatchObject({
      status: "applied",
    });
  });
});

describe("what is shared", () => {
  const notes = [1, 2, 3].map((n) =>
    put("meeting_notes", `m${n}`, {
      title: `Meeting ${n}`,
      meeting_started_at: n * 1_000,
      markdown: n === 2 ? "We agreed on the budget" : "Nothing much",
    }),
  );
  const toolNames = async (d: Deployment, token: string) => {
    const { result } = await (await send(d, token, "tools/list")).json();
    return (result.tools as { name: string }[]).map(({ name }) => name);
  };

  test("summaries need meetings:read; transcripts and calendar events are never there", async () => {
    const { d, user, token } = await setup(...notes);
    const names = await toolNames(d, token);
    expect(names).toContain("list_meeting_notes");
    for (const never of ["get_meeting_transcript", "search_transcripts", "manage_calendar_event"])
      expect(names).not.toContain(never);

    const narrow = await tokenFor(user, ["tasks:read"]);
    expect((await toolNames(d, narrow)).filter((name) => /meeting|transcript/.test(name))).toEqual(
      [],
    );
    // A token that claims transcripts is no good for anything else either.
    const claims: McpScope[] = ["tasks:read", "meetings:transcripts:read"];
    const response = await send(d, await tokenFor(user, claims), "tools/list");
    expect(response.status).toBe(401);
  });

  test("summaries are listed newest first, read and searched", async () => {
    const { d, token } = await setup(...notes);
    const list = await call(d, token, "list_meeting_notes", { limit: 2 });
    expect(list).toMatchObject({ meetings: [{ meetingId: "m3" }, { meetingId: "m2" }] });
    const one = await call(d, token, "get_meeting_notes", { meetingId: "m2" });
    expect(one).toMatchObject({ title: "Meeting 2", markdown: "We agreed on the budget" });
    const found = await call(d, token, "search_meetings", { query: "BUDGET agreed" });
    expect(found.matches).toHaveLength(1);
    expect(found).toMatchObject({ matches: [{ meetingId: "m2" }] });
  });

  test("the schedule says that calendars are missing", async () => {
    const { d, token } = await setup();
    const day = "2030-01-07";
    const schedule = await call(d, token, "get_schedule", { start: day, end: day });
    expect(schedule.timeZone).toBe("America/Los_Angeles");
    expect(schedule.coverage).toEqual({
      level: "cal_only",
      missing: ["Apple/Google EventKit calendars"],
    });
  });

  test("records over one page long are all read", async () => {
    const { d, token } = await setup();
    const { userId } = await d.signUp("cleo");
    await d.t.run(async (ctx) => {
      for (let i = 0; i < 2_050; i++)
        await ctx.db.insert("tasks", {
          uuid: `t${i}`,
          title: `T${i}`,
          position: i,
          when: "anytime",
          created_at: 1,
          updated_at: 1,
          owner_id: userId,
        });
    });
    const cleo = await tokenFor({ userId } as User);
    const args = { taskUuid: "t2049", title: "Last" };
    expect(await call(d, cleo, "upsert_task", args)).toMatchObject({ status: "applied" });
    expect(await call(d, token, "list_tasks")).toMatchObject({ tasks: [] });
  });
});

describe("busy times", () => {
  const DAY_MS = 86_400_000;
  // A Monday, planned for from 7:00 in Los Angeles.
  const at = (time: string) => Date.parse(`2030-01-07T${time}:00-08:00`);
  const slot = (start: string, end: string) => ({ startAt: at(start), endAt: at(end) });
  const DAY = { start: "2030-01-07", end: "2030-01-07" };
  const PARTIAL = {
    level: "partial",
    missing: ["Apple/Google EventKit calendars (busy times only)"],
  };
  const CAL_ONLY = { level: "cal_only", missing: ["Apple/Google EventKit calendars"] };
  const share = (
    user: Pick<User, "client">,
    slots: { startAt: number; endAt: number }[],
    deviceId = "mac",
  ) => user.client.mutation(api.mcp.replaceBusySlots, { deviceId, slots });
  const rows = ({ t }: Deployment) =>
    t.run(async (ctx) =>
      (await ctx.db.query("busy_slots").collect()).map(({ start_at, end_at }) => [
        start_at,
        end_at,
      ]),
    );
  const iso = (time: string) => new Date(at(time)).toISOString();
  const spans = (schedule: Json) =>
    (schedule.events as { start: string; end: string }[]).map(({ start, end }) => [
      new Date(start).toISOString(),
      new Date(end).toISOString(),
    ]);

  test("are joined, and take the place of that Mac's alone", async () => {
    const { d, user } = await setup();
    await share(user, [slot("10:00", "11:00"), slot("09:00", "10:30"), slot("13:00", "14:00")]);
    expect(await rows(d)).toEqual([
      [at("09:00"), at("11:00")],
      [at("13:00"), at("14:00")],
    ]);
    await share(user, [slot("15:00", "16:00")], "other");
    await share(user, [slot("08:00", "09:00")]);
    expect((await rows(d)).sort()).toEqual([
      [at("08:00"), at("09:00")],
      [at("15:00"), at("16:00")],
    ]);
  });

  test("are times and nothing else", async () => {
    const { d, user } = await setup();
    await share(user, [slot("09:00", "10:00")]);
    const [row] = await d.t.run((ctx) => ctx.db.query("busy_slots").collect());
    expect(Object.keys(row ?? {}).sort()).toEqual([
      "_creationTime",
      "_id",
      "device_id",
      "end_at",
      "owner_id",
      "start_at",
      "updated_at",
    ]);
    for (const extra of [{ title: "1:1" }, { calendar: "Work" }, { eventId: "e" }])
      await expect(share(user, [{ ...slot("09:00", "10:00"), ...extra }])).rejects.toThrow();
    const insert = d.t.run(async (ctx) => {
      const { _id, _creationTime, ...fields } = row ?? {};
      await ctx.db.insert("busy_slots", { ...fields, title: "1:1" } as never);
    });
    await expect(insert).rejects.toThrow();
    expect(await rows(d)).toHaveLength(1);
  });

  test("that make no sense, or are too many, change nothing", async () => {
    const { d, user } = await setup();
    await share(user, [slot("09:00", "10:00")]);
    const good = slot("11:00", "12:00");
    for (const bad of [
      slot("10:00", "10:00"),
      slot("11:00", "10:00"),
      { startAt: Number.NaN, endAt: 1 },
      { startAt: 1, endAt: Number.POSITIVE_INFINITY },
      { startAt: 1, endAt: 9e15 },
    ])
      await expect(share(user, [good, bad])).rejects.toThrow("INVALID_INPUT");
    const many = Array.from({ length: 501 }, (_, n) => ({ startAt: n * 10, endAt: n * 10 + 5 }));
    await expect(share(user, many)).rejects.toThrow("INVALID_INPUT");
    for (const id of ["", " ", "x".repeat(101)])
      await expect(share(user, [good], id)).rejects.toThrow("INVALID_INPUT");
    expect(await rows(d)).toEqual([[at("09:00"), at("10:00")]]);
    // A user has only so many Macs, so all can be cleared at once.
    for (let n = 1; n < 10; n++) await share(user, [good], `mac${n}`);
    await expect(share(user, [good], "mac10")).rejects.toThrow("TOO_MANY_DEVICES");
    await share(user, [good], "mac9");
  });

  test("need a sign-in, of the account they are for", async () => {
    const { d, user } = await setup();
    const ben = await d.signUp("ben");
    const slots = [slot("09:00", "10:00")];
    await expect(share({ client: d.t } as never, slots)).rejects.toThrow("NOT_AUTHENTICATED");
    await expect(d.t.mutation(api.mcp.clearBusySlots, {})).rejects.toThrow("NOT_AUTHENTICATED");
    await share(user, slots);
    const accountId = ben.userId;
    const wrong = { deviceId: "mac", slots: [], accountId };
    await expect(user.client.mutation(api.mcp.replaceBusySlots, wrong)).rejects.toThrow(
      "ACCOUNT_CHANGED",
    );
    await expect(user.client.mutation(api.mcp.clearBusySlots, { accountId })).rejects.toThrow(
      "ACCOUNT_CHANGED",
    );
    expect(await rows(d)).toHaveLength(1);
  });

  test("show in their own user's schedule alone, until they are cleared", async () => {
    const { d, user, token } = await setup();
    const ben = await d.signUp("ben");
    const bens = await tokenFor(ben);
    const schedule = (who: string) => call(d, who, "get_schedule", DAY);
    expect((await schedule(token)).coverage).toEqual(CAL_ONLY);
    await share(user, [slot("09:00", "10:00")]);
    // The same calendars on another Mac.
    await share(user, [slot("09:00", "10:00"), slot("12:00", "13:00")], "other");
    await share(user, [{ startAt: at("09:00") + DAY_MS, endAt: at("10:00") + DAY_MS }], "third");

    const mine = await schedule(token);
    expect(mine.coverage).toEqual(PARTIAL);
    expect(spans(mine)).toEqual([
      [iso("09:00"), iso("10:00")],
      [iso("12:00"), iso("13:00")],
    ]);
    // No name was ever sent; at most the stand-in for one is there.
    expect(JSON.stringify(mine.events)).not.toMatch(/"(calendar|location|notes|id)"/);
    // Those of a day with none are known too.
    const free = { start: "2030-01-05", end: "2030-01-05" };
    expect(await call(d, token, "get_schedule", free)).toMatchObject({
      coverage: PARTIAL,
      events: [],
    });
    expect(await schedule(bens)).toMatchObject({ coverage: CAL_ONLY, events: [] });

    await share(ben, [slot("15:00", "16:00")]);
    await user.client.mutation(api.mcp.clearBusySlots, {});
    expect(await schedule(token)).toMatchObject({ coverage: CAL_ONLY, events: [] });
    expect(spans(await schedule(bens))).toEqual([[iso("15:00"), iso("16:00")]]);
  });

  test("are planned around, and the Mac still has the last word", async () => {
    const { d, user, token } = await setup(task("t1", { estimate_min: 60 }));
    const plan = () => call(d, token, "propose_schedule", { taskUuids: ["t1"] });
    const planned = async (proposalId: string) => {
      const row = await d.t.run((ctx) =>
        ctx.db
          .query("mcp_proposals")
          .withIndex("by_proposal_id", (q) => q.eq("proposal_id", proposalId))
          .unique(),
      );
      const { changes } = JSON.parse(row?.proposal_json ?? "{}") as {
        changes: { after: { start_at: string; end_at: string } }[];
      };
      return changes.map(({ after }) => ({
        startAt: Date.parse(after.start_at),
        endAt: Date.parse(after.end_at),
      }));
    };
    const before = await plan();
    expect(before).toMatchObject({ coverage: CAL_ONLY, requiresLocalFinalization: true });
    const taken = await planned(before.proposalId);
    expect(taken.length).toBeGreaterThan(0);
    await share(user, taken);

    const after = await plan();
    expect(after).toMatchObject({ coverage: PARTIAL, requiresLocalFinalization: true });
    const times = await planned(after.proposalId);
    expect(times.length).toBeGreaterThan(0);
    for (const { startAt, endAt } of times)
      expect(taken.some((busy) => startAt < busy.endAt && busy.startAt < endAt)).toBe(false);
    const commit = { proposalId: after.proposalId };
    expect((await call(d, token, "commit_proposal", commit)).error).toMatchObject({
      code: "LOCAL_FINALIZATION_REQUIRED",
    });
    expect(
      await call(d, token, "commit_proposal", { ...commit, allowPartialCoverage: true }),
    ).toMatchObject({ status: "applied" });

    await user.client.mutation(api.mcp.clearBusySlots, {});
    expect((await plan()).coverage).toEqual(CAL_ONLY);
  });

  const proposalRows = ({ t }: Deployment) =>
    t.run((ctx) => ctx.db.query("mcp_proposals").collect());

  test("are nowhere in a proposal, so clearing them leaves none", async () => {
    const block = put("time_blocks", "b1", {
      task_uuid: "t1",
      start_at: "2030-01-07T09:00:00-08:00",
      end_at: "2030-01-07T10:00:00-08:00",
      time_zone: "America/Los_Angeles",
      source: "manual",
    });
    const { d, user, token } = await setup(task("t1"), block);
    // Odd times, which nothing else has.
    const busy = [slot("13:07", "13:41"), slot("16:03", "16:09")];
    await share(user, busy);
    const { proposalId } = await call(d, token, "propose_changes", {
      intents: [{ kind: "move_block", blockUuid: "b1", start: "2030-01-07T13:00" }],
    });
    const args = { proposalId, allowPartialCoverage: true };
    expect(await call(d, token, "commit_proposal", args)).toMatchObject({ status: "applied" });
    await user.client.mutation(api.mcp.clearBusySlots, {});
    expect(await rows(d)).toEqual([]);
    const kept = await proposalRows(d);
    expect(kept).toHaveLength(1);
    expect(kept[0]).not.toHaveProperty("clashes");
    const stored = JSON.stringify(kept);
    for (const { startAt, endAt } of busy)
      for (const ms of [startAt, endAt]) {
        expect(stored).not.toContain(String(ms));
        expect(stored).not.toContain(new Date(ms).toISOString().slice(0, 16));
      }
    for (const time of ["13:07", "13:41", "16:03", "16:09"]) expect(stored).not.toContain(time);
  });

  test("a proposal that names any is stored without them, and old ones are cleared", async () => {
    const { d, user, token } = await setup(task("t1"));
    const ben = await d.signUp("ben");
    const { proposalId } = await call(d, token, "propose_changes", {
      intents: [{ kind: "complete_task", taskUuid: "t1" }],
    });
    const clashes = [{ start: at("09:00"), end: at("10:00") }];
    const get = (ownerId: User["userId"], id = proposalId) =>
      d.t.query(internal.mcp.store.getProposal, { ownerId, proposalId: id });
    const stored = JSON.parse((await get(user.userId)) ?? "{}");
    const json = JSON.stringify({
      ...stored,
      proposal: { ...stored.proposal, id: "prop_2" },
      clashes,
    });
    const saved = await d.t.mutation(internal.mcp.store.saveProposal, {
      ownerId: ben.userId,
      json,
    });
    expect(JSON.parse(saved)).not.toHaveProperty("clashes");
    for (const row of await proposalRows(d)) expect(row).not.toHaveProperty("clashes");

    // Rows from before that.
    await d.t.run(async (ctx) => {
      for (const { _id } of await ctx.db.query("mcp_proposals").collect())
        await ctx.db.patch(_id, { clashes });
    });
    expect(JSON.parse((await get(user.userId)) ?? "{}")).not.toHaveProperty("clashes");
    await user.client.mutation(api.mcp.clearBusySlots, {});
    // Each user's own alone.
    for (const row of await proposalRows(d))
      expect(row.clashes).toEqual(row.owner_id === user.userId ? undefined : clashes);
  });

  test("old proposals are cleared of them however many there are", async () => {
    const { d, user } = await setup();
    await d.t.run(async (ctx) => {
      for (let n = 0; n < 2_001; n++)
        await ctx.db.insert("mcp_proposals", {
          proposal_id: `prop_${n}`,
          owner_id: user.userId,
          status: "pending",
          expires_at: 1,
          request_hash: "",
          proposal_json: "{}",
          view_json: "{}",
          clashes: [{ start: 1, end: 2 }],
          created_at: 1,
        });
    });
    await user.client.mutation(api.mcp.clearBusySlots, {});
    const left = async () => (await proposalRows(d)).filter(({ clashes }) => clashes).length;
    expect(await left()).toBe(1);
    // Applying the remaining pending proposal between pages must not move it behind the cursor.
    await d.t.run(async (ctx) => {
      const remaining = await ctx.db
        .query("mcp_proposals")
        .withIndex("by_proposal_id", (q) => q.eq("proposal_id", "prop_2000"))
        .unique();
      if (remaining) await ctx.db.patch(remaining._id, { status: "applied" });
    });
    for (let n = 0; n < 50 && (await left()) > 0; n++) {
      await Bun.sleep(1);
      await d.t.finishInProgressScheduledFunctions();
    }
    expect(await left()).toBe(0);
  });

  test("don't show, even as a level, without schedule:read", async () => {
    const { d, user, token } = await setup(task("t1"));
    await share(user, [slot("09:00", "10:00")]);
    const narrow = await tokenFor(user, ["tasks:read", "proposals:create"]);
    const args = {
      intents: [{ kind: "complete_task", taskUuid: "t1" }],
      idempotencyKey: "k",
    };
    const readBy = async (who: string, proposalId: unknown) => {
      const uri = `cal://proposals/${proposalId}`;
      const body = await (await send(d, who, "resources/read", { uri })).json();
      return JSON.parse(body.result.contents[0].text) as Json;
    };
    const own = await call(d, narrow, "propose_changes", {
      intents: args.intents,
    });
    // It never knew, so not even someone who may ask finds out from this one.
    expect(own.coverage).toEqual({ level: "cal_only" });
    expect((await readBy(narrow, own.proposalId)).coverage).toEqual({ level: "cal_only" });
    expect((await readBy(token, own.proposalId)).coverage).toEqual(CAL_ONLY);
    // One made by an assistant that may see them.
    const full = await call(d, token, "propose_changes", args);
    expect(full.coverage).toEqual(PARTIAL);
    expect((await readBy(narrow, full.proposalId)).coverage).toEqual({ level: "cal_only" });
    // Asked for again with its key.
    const again = await call(d, narrow, "propose_changes", args);
    expect(again).toMatchObject({ proposalId: full.proposalId });
    expect(again.coverage).toEqual({ level: "cal_only" });
  });

  test("stop counting once stale, and are cleared when stale or over", async () => {
    const { d, user, token } = await setup();
    const now = Date.now();
    const over = { startAt: now - 3 * DAY_MS, endAt: now - 2 * DAY_MS };
    const lately = { startAt: now - 5_000, endAt: now - 1_000 };
    await share(user, [over, lately, slot("09:00", "10:00")]);
    await share(user, [slot("12:00", "13:00")], "gone");
    const prune = () => d.t.mutation(internal.mcp.store.pruneBusySlots, {});
    expect(await prune()).toBe(1);
    const age = (deviceId: string) =>
      d.t.run(async (ctx) => {
        for (const row of await ctx.db.query("busy_slots").collect())
          if (row.device_id === deviceId)
            await ctx.db.patch(row._id, { updated_at: now - 8 * DAY_MS });
      });
    await age("gone");
    // Not waiting for the cleanup.
    expect(spans(await call(d, token, "get_schedule", DAY))).toEqual([
      [iso("09:00"), iso("10:00")],
    ]);
    expect(await prune()).toBe(1);
    expect(await rows(d)).toHaveLength(2);
    await age("mac");
    expect((await call(d, token, "get_schedule", DAY)).coverage).toEqual(CAL_ONLY);
    expect(await prune()).toBe(2);
    expect(await rows(d)).toEqual([]);
  });

  test("are cleared in several runs when there are many", async () => {
    const { d, user } = await setup();
    await d.t.run(async (ctx) => {
      for (let n = 0; n < 1_200; n++)
        await ctx.db.insert("busy_slots", {
          owner_id: user.userId,
          device_id: "mac",
          start_at: n,
          end_at: n + 1,
          updated_at: 1,
        });
    });
    expect(await d.t.mutation(internal.mcp.store.pruneBusySlots, {})).toBe(1_000);
    for (let n = 0; n < 50 && (await rows(d)).length > 0; n++) {
      await Bun.sleep(1);
      await d.t.finishInProgressScheduledFunctions();
    }
    expect(await rows(d)).toEqual([]);
  });
});
