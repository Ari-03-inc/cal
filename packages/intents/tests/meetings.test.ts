import { describe, expect, test } from "bun:test";
import {
  compileIntents,
  compileMeetingTaskIntent,
  type MeetingOutcomes,
  meetingFollowUpEventDraft,
  meetingProposals,
  proposalIdentity,
  readProposalPayload,
} from "../src";

const zone = "America/Los_Angeles";
const now = new Date("2026-10-28T10:40:00-07:00");
const meeting = { id: "m-1", transcriptRevision: 2 };
const outcomes: MeetingOutcomes = {
  actions: [
    {
      title: "Review the PR",
      owner: "self",
      dueDate: "2026-10-30",
      estimateMin: 45,
      evidenceSegmentIds: [3],
    },
    { title: "Send the list", owner: "other", assigneeName: "Sam", evidenceSegmentIds: [4] },
  ],
  followUps: [{ title: "Beta planning", suggestedDate: "2026-10-30", evidenceSegmentIds: [5] }],
};
const snapshot = {
  tasks: [],
  time_blocks: [],
  projects: [],
  areas: [],
  habits: [],
  habit_entries: [],
  habit_pauses: [],
};
const compile = (intents: Parameters<typeof compileIntents>[1]) =>
  compileIntents(snapshot, intents, {
    now,
    timeZone: zone,
    origin: "app",
    coverage: { level: "full" },
  });

describe("proposals from notes", () => {
  test("say what each is, whose, and where it was said", () => {
    expect(meetingProposals(meeting, outcomes)).toMatchObject([
      {
        kind: "task",
        owner: "self",
        title: "Review the PR",
        payload: { dueDate: "2026-10-30", estimateMin: 45 },
        evidenceSegmentIds: [3],
        transcriptRevision: 2,
      },
      { kind: "task", owner: "other", payload: { assigneeName: "Sam" } },
      { kind: "event", owner: "self", payload: { suggestedDate: "2026-10-30" } },
    ]);
  });

  test("have keys that wording's case and punctuation don't change, but everything else does", () => {
    const key = (title: string, owner: "self" | "other" = "self", of = meeting) =>
      meetingProposals(of, {
        actions: [{ title, owner, evidenceSegmentIds: [] }],
        followUps: [],
      })[0]?.idempotencyKey;
    expect(key("Review the PR")).toBe(key(" review  the PR. "));
    expect(key("Review the PR")).not.toBe(key("Review the docs"));
    expect(key("Review the PR")).not.toBe(key("Review the PR", "other"));
    expect(key("Review the PR")).not.toBe(
      key("Review the PR", "self", { ...meeting, transcriptRevision: 3 }),
    );
    expect(key("Review the PR")).not.toBe(key("Review the PR", "self", { ...meeting, id: "m-2" }));
    // Nothing in it is a letter or digit.
    expect(key("👍")).not.toBe(key("🚀"));
  });

  test("two people's promises are two, however alike", () => {
    const from = (names: (string | undefined)[]) =>
      meetingProposals(meeting, {
        actions: names.map((assigneeName) => ({
          title: "Send the list",
          owner: "other" as const,
          ...(assigneeName && { assigneeName }),
          evidenceSegmentIds: [1],
        })),
        followUps: [],
      }).map(({ payload }) => payload.assigneeName);
    expect(from(["Sam", "Alex", undefined])).toEqual(["Sam", "Alex", undefined]);
    expect(from(["Sam", " sam. "])).toEqual(["Sam"]);
  });

  test("follow-ups on two days or at two times are two", () => {
    const from = (...at: [string?, string?][]) =>
      meetingProposals(meeting, {
        actions: [],
        followUps: at.map(([suggestedDate, suggestedStartTime]) => ({
          title: "Beta planning",
          ...(suggestedDate && { suggestedDate }),
          ...(suggestedStartTime && { suggestedStartTime }),
          evidenceSegmentIds: [1],
        })),
      });
    const day = "2026-10-30";
    expect(from([day, "09:00"], [day, "14:00"], ["2026-11-02", "09:00"], [])).toHaveLength(4);
    expect(from([day, "09:00"], [day, "09:00"])).toHaveLength(1);
  });

  test("are the same thing in another transcript, whoever and whenever it says", () => {
    const later = meetingProposals({ ...meeting, transcriptRevision: 3 }, outcomes);
    const identities = meetingProposals(meeting, outcomes).map((each) =>
      proposalIdentity(each.idempotencyKey),
    );
    expect(later.map((each) => proposalIdentity(each.idempotencyKey))).toEqual(identities);
    expect(new Set(identities).size).toBe(3);
  });

  test("said twice are one, with both places", () => {
    const twice = meetingProposals(meeting, {
      actions: [
        { title: "Review the PR", owner: "self", evidenceSegmentIds: [3] },
        { title: "review the pr", owner: "self", estimateMin: 20, evidenceSegmentIds: [3, 9] },
      ],
      followUps: [],
    });
    expect(twice).toHaveLength(1);
    expect(twice[0]).toMatchObject({
      title: "Review the PR",
      payload: { estimateMin: 20 },
      evidenceSegmentIds: [3, 9],
    });
  });

  test("a stored payload keeps only what is valid", () => {
    expect(
      readProposalPayload({
        dueDate: "2026-02-30",
        estimateMin: -1,
        suggestedStartTime: "9:00",
        durationMin: 30,
        notes: " ",
        edited: "yes",
        path: "/etc",
      }),
    ).toEqual({ durationMin: 30 });
    expect(readProposalPayload(null)).toEqual({});
  });
});

describe("an action item", () => {
  const [own, other] = meetingProposals(meeting, outcomes);
  const source = { meetingTitle: "Standup", evidence: "00:13" };

  test("becomes a to-do that says where it came from", () => {
    if (!own) throw new Error("No proposal");
    const { changes } = compile(compileMeetingTaskIntent(own, source));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      kind: "insert",
      table: "tasks",
      after: {
        title: "Review the PR",
        when: "inbox",
        deadline: "2026-10-30",
        estimate_min: 45,
        notes: 'From "Standup" at 00:13',
      },
    });
  });

  test("with a schedule also gets a block, before it is due", () => {
    if (!own) throw new Error("No proposal");
    const proposal = compile(compileMeetingTaskIntent(own, { ...source, schedule: true }));
    expect(proposal.unplaced).toEqual([]);
    const [task, block] = proposal.changes;
    expect([task?.table, block?.table]).toEqual(["tasks", "time_blocks"]);
    if (block?.kind !== "insert") throw new Error("No block");
    expect(block.after.task_uuid).toBe(task?.uuid ?? "");
    const start = Date.parse(String(block.after.start_at));
    expect(start).toBeGreaterThanOrEqual(now.getTime());
    expect(start).toBeLessThan(Date.parse("2026-10-31T00:00:00-07:00"));
  });

  test("of someone else's is a to-do to wait for them", () => {
    if (!other) throw new Error("No proposal");
    expect(compileMeetingTaskIntent(other, source)[0]).toMatchObject({
      title: "Waiting on Sam: Send the list",
    });
    expect(compileMeetingTaskIntent({ ...other, payload: {} }, source)[0]).toMatchObject({
      title: "Waiting on others: Send the list",
    });
  });
});

describe("a follow-up meeting", () => {
  const held = {
    title: "Standup",
    startedAt: Date.parse("2026-10-28T09:31:00-07:00"),
    evidence: "00:17",
  };
  const draft = (payload: object, at = now) =>
    meetingFollowUpEventDraft({ title: "Beta planning", payload }, held, zone, at);

  test("is held when they said", () => {
    expect(
      draft({
        suggestedDate: "2026-10-30",
        suggestedStartTime: "14:00",
        durationMin: 45,
        notes: "Pick the testers",
      }),
    ).toEqual({
      title: "Beta planning",
      start: "2026-10-30T14:00:00-07:00",
      end: "2026-10-30T14:45:00-07:00",
      notes: 'Pick the testers\n\nFrom "Standup" at 00:17',
    });
  });

  test("otherwise a week later at the same time by the clock, even across a time change", () => {
    expect(draft({})).toMatchObject({
      start: "2026-11-04T09:30:00-08:00",
      end: "2026-11-04T10:00:00-08:00",
    });
    // Looked at a month on, it is still to come.
    expect(draft({}, new Date("2026-11-28T10:00:00-08:00")).start).toBe(
      "2026-12-02T09:30:00-08:00",
    );
  });
});
