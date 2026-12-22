import { describe, expect, test } from "bun:test";
import type { FunctionArgs } from "convex/server";
import { convexTest } from "convex-test";
import { api } from "../convex/_generated/api";
import schema from "../convex/schema";
import { hasLink, withoutLinks } from "../convex/syncTables";

// convex-test normally uses Vite's import.meta.glob; under bun we list modules by hand.
const modules = {
  "../convex/_generated/api.js": () => import("../convex/_generated/api.js"),
  "../convex/_generated/server.js": () => import("../convex/_generated/server.js"),
  "../convex/auth.ts": () => import("../convex/auth"),
  "../convex/sync.ts": () => import("../convex/sync"),
};

type Op = FunctionArgs<typeof api.sync.upload>["ops"][number];
type Batch = [device: string, ops: Op[]];

const task = (overrides: Record<string, string | number | null> = {}) => ({
  title: "Write plan",
  position: 0,
  when: "inbox",
  created_at: 1,
  updated_at: 1,
  ...overrides,
});

const put = (id: string, data: Op["data"] = task()): Op => ({
  op: "PUT",
  table: "tasks",
  id,
  data,
});
const patch = (id: string, data: Op["data"]): Op => ({ op: "PATCH", table: "tasks", id, data });
const del = (id: string): Op => ({ op: "DELETE", table: "tasks", id });

// A fresh backend with one signed-in user. Convex Auth subjects are `userId|sessionId`.
async function setup() {
  const t = convexTest(schema, modules);
  const signIn = async () => {
    // The JWT subject is the Better Auth user id, which users.authId maps to Cal's id.
    const authId = crypto.randomUUID();
    const userId = await t.run((ctx) => ctx.db.insert("users", { authId }));
    const client = t.withIdentity({ subject: authId });
    // Uploads one batch as `device`, one of this user's devices.
    const upload = (device: string, ...ops: Op[]) =>
      client.mutation(api.sync.upload, { device, ops });
    const pull = (after: number) => client.query(api.sync.pull, { after });
    return { userId, upload, pull };
  };
  // Task rows without Convex bookkeeping, for comparing outcomes across runs.
  const tasks = () =>
    t.run(async (ctx) =>
      (await ctx.db.query("tasks").collect()).map(
        ({ _id, _creationTime, owner_id, ...row }) => row,
      ),
    );
  return { t, signIn, tasks, ...(await signIn()) };
}

// Runs the batches in order and in reverse, returning both final task tables.
async function bothOrders(seed: Op[], batches: Batch[]) {
  const run = async (ordered: Batch[]) => {
    const { upload, tasks } = await setup();
    await upload("seed", ...seed);
    for (const [device, ops] of ordered) await upload(device, ...ops);
    return tasks();
  };
  return [await run(batches), await run([...batches].reverse())];
}

describe("sync:upload", () => {
  test("PUT inserts a row owned by the caller and ignores reserved columns", async () => {
    const { t, upload, userId } = await setup();
    await upload("a", put("t1", { ...task(), owner_id: "spoofed", id: "x" }));
    const rows = await t.run((ctx) => ctx.db.query("tasks").collect());
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ uuid: "t1", owner_id: userId, title: "Write plan" });
  });

  test("replaying the same PUT is a no-op", async () => {
    const { upload, tasks } = await setup();
    await upload("a", put("t1"));
    const before = await tasks();
    await upload("a", put("t1"));
    expect(await tasks()).toEqual(before);
  });

  test("a newer NULL clears an optional field", async () => {
    const { upload, tasks } = await setup();
    await upload("a", put("t1", task({ notes: "draft" })));
    await upload("a", patch("t1", { notes: null, updated_at: 2 }));
    const [row] = await tasks();
    expect(row?.notes).toBeUndefined();
  });

  test("edits to different fields from two devices both survive, in either order", async () => {
    const results = await bothOrders(
      [put("t1")],
      [
        ["a", [patch("t1", { title: "From A", updated_at: 20 })]],
        ["b", [patch("t1", { notes: "From B", updated_at: 30 })]],
      ],
    );
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.[0]).toMatchObject({ title: "From A", notes: "From B", updated_at: 30 });
  });

  test("the newer edit to the same field wins, in either order", async () => {
    const results = await bothOrders(
      [put("t1")],
      [
        ["a", [patch("t1", { title: "Older", updated_at: 20 })]],
        ["b", [patch("t1", { title: "Newer", updated_at: 30 })]],
      ],
    );
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.[0]?.title).toBe("Newer");
  });

  test("equal timestamps are tie-broken by device, in either order", async () => {
    const results = await bothOrders(
      [put("t1")],
      [
        ["a", [patch("t1", { title: "From A", updated_at: 20 })]],
        ["b", [patch("t1", { title: "From B", updated_at: 20 })]],
      ],
    );
    expect(results[0]).toEqual(results[1]);
    expect(results[0]?.[0]?.title).toBe("From B");
  });

  test("successive edits from one device in the same millisecond keep the last", async () => {
    const { upload, tasks } = await setup();
    await upload("a", put("t1"));
    await upload("a", patch("t1", { title: "First", updated_at: 20 }));
    await upload("a", patch("t1", { title: "Second", updated_at: 20 }));
    expect((await tasks())[0]?.title).toBe("Second");
  });

  test("a retry after another device's edit does not overwrite it", async () => {
    const { upload, tasks } = await setup();
    await upload("seed", put("t1"));
    const fromA = patch("t1", { title: "From A", updated_at: 20 });
    await upload("a", fromA);
    await upload("b", patch("t1", { title: "From B", updated_at: 20 }));
    await upload("a", fromA);
    expect((await tasks())[0]?.title).toBe("From B");
  });

  test("a PUT retried after another device deleted the row stays deleted", async () => {
    const { upload, tasks } = await setup();
    await upload("a", put("t1")); // A's response is lost, so A will retry.
    await upload("b", del("t1"));
    await upload("a", put("t1"));
    await upload("a", patch("t1", { title: "Edited offline", updated_at: 99 }));
    expect(await tasks()).toHaveLength(0);
  });

  test("returns the server's current records, including when the write lost", async () => {
    const { upload } = await setup();
    await upload("a", put("t1"), put("t2"));
    await upload("b", patch("t1", { title: "Newer", updated_at: 30 }), del("t2"));
    const records = await upload(
      "a",
      patch("t1", { title: "Older", updated_at: 20 }),
      patch("t2", { title: "Gone", updated_at: 40 }),
    );
    expect(
      records.map(({ uuid, row }) => [uuid, row && "title" in row ? row.title : null]),
    ).toEqual([
      ["t1", "Newer"],
      ["t2", null],
    ]);
    expect(records[0]?.row).not.toHaveProperty("owner_id");
  });

  test("rejects writes without a valid updated_at", async () => {
    const { upload } = await setup();
    const { updated_at, ...noTimestamp } = task();
    await expect(upload("a", put("t1", noTimestamp))).rejects.toThrow("INVALID");
    await upload("a", put("t2"));
    await expect(upload("a", patch("t2", { title: "x" }))).rejects.toThrow("INVALID");
    await expect(upload("a", patch("t2", { title: "x", updated_at: -1 }))).rejects.toThrow(
      "INVALID",
    );
    for (const updated_at of [1.5, Number.MAX_SAFE_INTEGER + 2]) {
      await expect(upload("a", patch("t2", { title: "x", updated_at }))).rejects.toThrow("INVALID");
    }
  });

  test("rejects writes to another user's rows, live or deleted, and rolls back the batch", async () => {
    const { upload, signIn, tasks } = await setup();
    await upload("a", put("t1"), put("t2"), del("t2"));
    const other = await signIn();
    await expect(
      other.upload("x", put("t3"), patch("t1", { title: "Hijacked", updated_at: 99 })),
    ).rejects.toThrow("NOT_AUTHORIZED");
    await expect(other.upload("x", put("t2"))).rejects.toThrow("NOT_AUTHORIZED");
    expect((await tasks()).map((row) => [row.uuid, row.title])).toEqual([["t1", "Write plan"]]);
  });

  test("rejects unauthenticated uploads", async () => {
    const { t } = await setup();
    await expect(t.mutation(api.sync.upload, { device: "a", ops: [put("t1")] })).rejects.toThrow(
      "NOT_AUTHENTICATED",
    );
  });

  test("schema validation rejects rows with missing required fields", async () => {
    const { upload } = await setup();
    await expect(upload("a", put("t1", { title: "No position", updated_at: 1 }))).rejects.toThrow();
  });
});

describe("sync:pull", () => {
  test("returns changed records in change order, with deletions as null rows", async () => {
    const { upload, pull } = await setup();
    await upload("a", put("t1"), put("t2"));
    await upload("a", patch("t1", { title: "Edited", updated_at: 2 }), del("t2"));
    const page = await pull(0);
    expect(page.more).toBe(false);
    expect(
      page.changes.map(({ uuid, row }) => [uuid, row && "title" in row ? row.title : null]),
    ).toEqual([
      ["t1", "Edited"],
      ["t2", null],
    ]);
    expect(page.changes[0]?.row).not.toHaveProperty("owner_id");
    expect(await pull(page.seq)).toEqual({ changes: [], seq: page.seq, more: false });
  });

  test("a later page holds only what changed after the cursor", async () => {
    const { upload, pull } = await setup();
    await upload("a", put("t1"), put("t2"));
    const { seq } = await pull(0);
    await upload("b", patch("t2", { notes: "From B", updated_at: 5 }));
    const page = await pull(seq);
    expect(page.changes.map(({ uuid, row }) => [uuid, row && "notes" in row && row.notes])).toEqual(
      [["t2", "From B"]],
    );
  });

  test("writes that change no values don't produce changes", async () => {
    const { upload, pull } = await setup();
    await upload("a", put("t1"));
    const { seq } = await pull(0);
    await upload("a", put("t1"));
    await upload("c", patch("t1", { title: "Stale", updated_at: 0 }));
    expect((await pull(seq)).changes).toEqual([]);
  });

  test("pages through more records than fit in one page", async () => {
    const { upload, pull } = await setup();
    const ids = Array.from({ length: 450 }, (_, i) => `t${i}`);
    await upload("a", ...ids.map((id) => put(id)));
    const seen: string[] = [];
    let after = 0;
    for (;;) {
      const page = await pull(after);
      seen.push(...page.changes.map((change) => change.uuid));
      after = page.seq;
      if (!page.more) break;
    }
    expect(seen).toEqual(ids);
  });

  test("returns only the caller's records", async () => {
    const { upload, signIn } = await setup();
    await upload("a", put("t1"));
    const other = await signIn();
    expect((await other.pull(0)).changes).toEqual([]);
  });

  test("rejects unauthenticated pulls", async () => {
    const { t } = await setup();
    await expect(t.query(api.sync.pull, { after: 0 })).rejects.toThrow("NOT_AUTHENTICATED");
  });
});

test("only the owner can pull a global habit pause", async () => {
  const { upload, pull, signIn } = await setup();
  const data = {
    start_date: "2026-10-21",
    end_date: "2026-11-03",
    label: "Trip",
    created_at: 1,
    updated_at: 1,
  };
  await upload("mac", { op: "PUT", table: "habit_pauses", id: "p", data });
  expect((await pull(0)).changes).toEqual([
    { table: "habit_pauses", uuid: "p", seq: 1, row: { ...data, uuid: "p" } },
  ]);
  const other = await signIn();
  expect((await other.pull(0)).changes).toEqual([]);
});

describe("meeting summaries", () => {
  const LIMIT = 32 * 1024;
  const note = (op: "PUT" | "PATCH", data: Op["data"]): Op => ({
    op,
    table: "meeting_notes",
    id: "n1",
    data,
  });
  const fields = (markdown: string) => ({
    title: "Standup",
    meeting_started_at: 1,
    markdown,
    created_at: 1,
    updated_at: 1,
  });
  const stored = (t: Awaited<ReturnType<typeof setup>>["t"]) =>
    t.run((ctx) => ctx.db.query("meeting_notes").collect());

  test("are kept up to 32 KiB of UTF-8, and refused over it", async () => {
    const { t, upload } = await setup();
    await upload("mac", note("PUT", fields("a".repeat(LIMIT))));
    expect((await stored(t))[0]?.markdown).toHaveLength(LIMIT);
    // Fewer characters than the limit, but more bytes.
    for (const markdown of ["a".repeat(LIMIT + 1), "語".repeat(LIMIT / 3 + 1)]) {
      await expect(upload("mac", note("PATCH", { markdown, updated_at: 2 }))).rejects.toThrow();
      const other = await setup();
      await expect(other.upload("mac", note("PUT", fields(markdown)))).rejects.toThrow();
      expect(await stored(other.t)).toEqual([]);
    }
    expect((await stored(t))[0]?.markdown).toBe("a".repeat(LIMIT));
  });

  test.each(["title", "template_name", "event_external_id"])(
    "take a %s of up to 1 KiB of UTF-8",
    async (name) => {
      const { t, upload } = await setup();
      await upload("mac", note("PUT", { ...fields("Notes"), [name]: "a".repeat(1024) }));
      for (const text of ["a".repeat(1025), "語".repeat(342)]) {
        await expect(upload("mac", note("PATCH", { [name]: text, updated_at: 2 }))).rejects.toThrow(
          `${name} of meeting_notes/n1 is over 1024 bytes`,
        );
        const other = await setup();
        await expect(
          other.upload("mac", note("PUT", { ...fields("Notes"), [name]: text })),
        ).rejects.toThrow();
        expect(await stored(other.t)).toEqual([]);
      }
      expect(await stored(t)).toMatchObject([{ [name]: "a".repeat(1024) }]);
    },
  );

  // Whatever a device's own check let through, for new summaries and changes to them alike.
  const refused = async (field: string, value: string | number, problem: string) => {
    const { t, upload } = await setup();
    const message = `${field} of meeting_notes/n1 ${problem}`;
    await expect(
      upload("mac", note("PUT", { ...fields("Notes"), [field]: value })),
    ).rejects.toThrow(message);
    expect(await stored(t)).toEqual([]);
    await upload("mac", note("PUT", fields("Notes")));
    await expect(upload("mac", note("PATCH", { [field]: value, updated_at: 2 }))).rejects.toThrow(
      message,
    );
    expect(await stored(t)).toMatchObject([fields("Notes")]);
  };

  test.each(["title", "template_name", "event_external_id", "event_occurrence_date", "markdown"])(
    "never have a link in their %s",
    async (field) => {
      for (const link of [
        "See https://docs.example.com/plan",
        "Join zoommtg://zoom.us/join?confno=1",
        "Call https://calls.unknown.example/r/abc",
        "[the plan](docs.example.com/plan)",
        "[the plan](/relative)",
        "[Agenda](<docs/Private Plan.pdf>)",
        "[ref]: /private/plan.pdf",
        "[ref]: <docs/Private Plan.pdf>",
        "file:/Users/example/Private.pdf",
        "id-https://example.com/event/1",
        "www.example.com",
        "mailto:sam@example.com",
      ])
        await refused(field, link, "has a link in it");
    },
  );

  test("have a real date and time", async () => {
    for (const date of ["", "tomorrow", "2026-02-30", "2026-10-28T25:00:00Z", "a".repeat(1000)])
      await refused("event_occurrence_date", date, "is not a date");
    for (const date of ["a".repeat(1025)])
      await refused("event_occurrence_date", date, "is over 1024 bytes");
    for (const time of [Number.NaN, Number.POSITIVE_INFINITY, 1e300]) {
      await refused("meeting_started_at", time, "is not a time");
      await refused("created_at", time, "is not a time");
    }
    const { t, upload } = await setup();
    for (const [at, date] of ["2026-10-28", "2026-10-28T16:30:00.000Z"].entries())
      await upload(
        "mac",
        note(at ? "PATCH" : "PUT", {
          ...(at ? { updated_at: 2 } : fields("Notes")),
          event_occurrence_date: date,
        }),
      );
    expect(await stored(t)).toMatchObject([{ event_occurrence_date: "2026-10-28T16:30:00.000Z" }]);
  });

  test("keep words that only look like a link", async () => {
    const { t, upload } = await setup();
    const markdown =
      "Booking.com and Node.js/Bun at 10:30, note: see [1] (Q3). Ask sam@example.com.";
    const id = "abc123@google.com/RID=783000000";
    await upload("mac", note("PUT", { ...fields(markdown), event_external_id: id }));
    expect(await stored(t)).toMatchObject([{ markdown, event_external_id: id }]);
    expect(withoutLinks(markdown)).toBe(markdown);
  });

  test("lose every link a device takes out", () => {
    expect(withoutLinks("See [the plan](https://a.example/x_(1)), or https://b.example.")).toBe(
      "See the plan, or (link removed).",
    );
    const deepNested = `${"![".repeat(11)}Agenda${"](/plans/10)".repeat(11)}`;
    expect(withoutLinks(deepNested)).toBe("Agenda");
    for (const text of [
      "[![logo](https://a.example/i.png)](https://b.example)",
      "<https://a.example>",
      "[a](zoommtg://x)[b](www.b.example)",
      "msteams:/l/meetup https://x",
      "[Agenda](<docs/Private Plan.pdf>)",
      "[ref]: <docs/Private Plan.pdf>",
      "file:/Users/example/Private.pdf",
      deepNested,
    ])
      expect(hasLink(withoutLinks(text))).toBe(false);
  });

  test("can't carry anything else, such as a transcript or attendees", async () => {
    const { t, upload } = await setup();
    for (const extra of ["transcript", "attendees", "audio_path", "meeting_url"])
      await expect(
        upload("mac", note("PUT", { ...fields("Notes"), [extra]: "private" })),
      ).rejects.toThrow();
    expect(await stored(t)).toEqual([]);
  });

  test("are only their owner's", async () => {
    const { upload, signIn } = await setup();
    await upload("mac", note("PUT", fields("Notes")));
    const other = await signIn();
    expect((await other.pull(0)).changes).toEqual([]);
    await expect(
      other.upload("mac", note("PATCH", { markdown: "Mine", updated_at: 9 })),
    ).rejects.toThrow();
  });
});
