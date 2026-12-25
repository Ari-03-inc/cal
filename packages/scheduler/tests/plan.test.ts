import { describe, expect, spyOn, test } from "bun:test";
import { combinedRisks, type PlanInput, plan, subtract } from "../src";

// Wednesday 2026-10-28 08:00 local; working hours 9–17 on weekdays.
const now = new Date(2026, 9, 28, 8, 0);
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 9, day, hour, minute).getTime();
const weekdays = Object.fromEntries(
  [1, 2, 3, 4, 5].map((weekday) => [weekday, [{ startMin: 9 * 60, endMin: 17 * 60 }]]),
);

const input = (overrides: Partial<PlanInput> = {}): PlanInput => ({
  now,
  horizonDays: 7,
  workingHours: weekdays,
  busy: [],
  work: [],
  frozenMin: 0,
  ...overrides,
});

const times = (result: ReturnType<typeof plan>) =>
  result.placements.map((placement) => [
    placement.id,
    new Date(placement.start).toTimeString().slice(0, 5),
    new Date(placement.end).toTimeString().slice(0, 5),
    new Date(placement.start).getDate(),
  ]);

describe("plan", () => {
  test("places work in the earliest free working time, around busy events", () => {
    const result = plan(
      input({
        busy: [{ start: at(28, 9), end: at(28, 10) }],
        work: [{ id: "a", title: "A", remainingMin: 60 }],
      }),
    );
    expect(times(result)).toEqual([["a", "10:00", "11:00", 28]]);
    expect(result.placements[0]?.reason).toContain("Earliest free slot");
  });

  test("splits long work into chunks of at most maxChunk", () => {
    const result = plan(
      input({ work: [{ id: "a", title: "A", remainingMin: 300, maxChunkMin: 120 }] }),
    );
    expect(times(result)).toEqual([
      ["a", "09:00", "11:00", 28],
      ["a", "11:00", "13:00", 28],
      ["a", "13:00", "14:00", 28],
    ]);
  });

  test("tighter deadlines go first", () => {
    const result = plan(
      input({
        workingHours: {
          3: [{ startMin: 9 * 60, endMin: 11 * 60 }],
          4: [{ startMin: 9 * 60, endMin: 11 * 60 }],
        },
        work: [
          { id: "later", title: "Later", remainingMin: 120, deadline: "2026-10-29" },
          { id: "soon", title: "Soon", remainingMin: 120, deadline: "2026-10-28" },
        ],
      }),
    );
    expect(times(result)).toEqual([
      ["soon", "09:00", "11:00", 28],
      ["later", "09:00", "11:00", 29],
    ]);
  });

  test("respects start days and reports what can't fit", () => {
    const result = plan(
      input({
        horizonDays: 2,
        work: [
          { id: "a", title: "A", remainingMin: 60, startDay: "2026-10-29" },
          { id: "b", title: "B", remainingMin: 20 * 60 },
        ],
      }),
    );
    expect(result.placements.find((each) => each.id === "a")?.start).toBe(at(29, 9));
    expect(result.unplaced).toEqual([
      { id: "b", remainingMin: 20 * 60 - 15 * 60, reason: "No free time in the next 2 days" },
    ]);
  });

  test("keeps the previous plan when it still fits", () => {
    const previous = [{ id: "a", start: at(28, 14), end: at(28, 15), reason: "" }];
    const result = plan(input({ previous, work: [{ id: "a", title: "A", remainingMin: 60 }] }));
    expect(times(result)).toEqual([["a", "14:00", "15:00", 28]]);
    expect(result.placements[0]?.reason).toContain("Kept from the last plan");
  });

  test("nothing in the frozen window moves, and new work starts after it", () => {
    const later = new Date(2026, 9, 28, 9, 30);
    const previous = [{ id: "a", start: at(28, 10), end: at(28, 11), reason: "kept" }];
    const result = plan(
      input({
        now: later,
        frozenMin: 90,
        previous,
        busy: [],
        work: [
          { id: "a", title: "A", remainingMin: 60 },
          { id: "b", title: "B", remainingMin: 30 },
        ],
      }),
    );
    expect(times(result)).toEqual([
      ["a", "10:00", "11:00", 28],
      ["b", "11:00", "11:30", 28],
    ]);
  });

  test("a kept block that runs past the frozen window still blocks its time", () => {
    const later = new Date(2026, 9, 28, 8, 30);
    const previous = [{ id: "a", start: at(28, 9, 30), end: at(28, 11), reason: "" }];
    const result = plan(
      input({
        now: later,
        frozenMin: 90,
        previous,
        work: [
          { id: "a", title: "A", remainingMin: 90 },
          { id: "b", title: "B", remainingMin: 60 },
        ],
      }),
    );
    expect(times(result)).toEqual([
      ["a", "09:30", "11:00", 28],
      ["b", "11:00", "12:00", 28],
    ]);
    expect(result.risks).toEqual([]);
  });

  test("never leaves a last piece smaller than the minimum chunk", () => {
    const result = plan(
      input({
        work: [{ id: "a", title: "A", remainingMin: 130, minChunkMin: 30, maxChunkMin: 120 }],
      }),
    );
    expect(times(result)).toEqual([
      ["a", "09:00", "10:40", 28],
      ["a", "10:45", "11:15", 28],
    ]);
  });

  test("pieces start on the step grid", () => {
    const result = plan(
      input({
        work: [
          { id: "a", title: "A", remainingMin: 50 },
          { id: "b", title: "B", remainingMin: 30 },
        ],
      }),
    );
    expect(times(result)).toEqual([
      ["a", "09:00", "09:50", 28],
      ["b", "10:00", "10:30", 28],
    ]);
  });

  test("risks account for start days", () => {
    const result = plan(
      input({
        workingHours: {
          3: [{ startMin: 9 * 60, endMin: 17 * 60 }],
          4: [{ startMin: 9 * 60, endMin: 10 * 60 }],
        },
        work: [
          {
            id: "a",
            title: "A",
            remainingMin: 120,
            startDay: "2026-10-29",
            deadline: "2026-10-29",
          },
        ],
      }),
    );
    expect(result.risks).toEqual([
      { deadline: "2026-10-29", workMin: 120, freeMin: 60, ids: ["a"] },
    ]);
  });

  test("a kept block that ends after its deadline is a risk", () => {
    const late = new Date(2026, 9, 28, 23, 0);
    const previous = [{ id: "a", start: at(28, 23, 30), end: at(29, 1, 30), reason: "" }];
    const result = plan(
      input({
        now: late,
        frozenMin: 90,
        previous,
        workingHours: {},
        work: [{ id: "a", title: "A", remainingMin: 120, deadline: "2026-10-28" }],
      }),
    );
    expect(result.risks).toEqual([{ deadline: "2026-10-28", workMin: 90, freeMin: 0, ids: ["a"] }]);
  });

  test("the same inputs give the same plan", () => {
    const work = [
      { id: "x", title: "X", remainingMin: 90, priority: 2 },
      { id: "y", title: "Y", remainingMin: 45, priority: 1 },
      { id: "z", title: "Z", remainingMin: 200, deadline: "2026-10-30" },
      { id: "w", title: "W", remainingMin: 3000, deadline: "2026-10-30" },
    ];
    expect(plan(input({ work }))).toEqual(plan(input({ work: [...work].reverse() })));
  });

  test("flags deadlines with more work than free time", () => {
    const result = plan(
      input({
        workingHours: { 3: [{ startMin: 9 * 60, endMin: 13 * 60 }] },
        work: [
          { id: "a", title: "A", remainingMin: 180, deadline: "2026-10-28" },
          { id: "b", title: "B", remainingMin: 120, deadline: "2026-10-28" },
        ],
      }),
    );
    expect(result.risks).toEqual([
      { deadline: "2026-10-28", workMin: 300, freeMin: 240, ids: ["a", "b"] },
    ]);
  });
});

describe("limits", () => {
  test("nothing starts before or ends after the hard limits, and the rest says why", () => {
    const result = plan(
      input({
        earliestStartMs: at(28, 10),
        latestEndMs: at(28, 12, 50),
        work: [{ id: "a", title: "A", remainingMin: 300, maxChunkMin: 60 }],
      }),
    );
    expect(times(result)).toEqual([
      ["a", "10:00", "11:00", 28],
      ["a", "11:00", "12:00", 28],
      ["a", "12:00", "12:50", 28],
    ]);
    expect(result.unplaced).toEqual([
      {
        id: "a",
        remainingMin: 130,
        reason: "Not enough free time before the 2026-10-28 12:50 cutoff",
      },
    ]);
  });

  test("an item's own limits apply to it alone", () => {
    const result = plan(
      input({
        work: [
          { id: "a", title: "A", remainingMin: 60, latestEndMs: at(28, 9, 30) },
          { id: "b", title: "B", remainingMin: 60, earliestStartMs: at(28, 14) },
          { id: "c", title: "C", remainingMin: 60 },
        ],
      }),
    );
    // Half of A would leave a valid half, but only the first fits before 9:30.
    expect(times(result)).toEqual([
      ["a", "09:00", "09:30", 28],
      ["c", "09:30", "10:30", 28],
      ["b", "14:00", "15:00", 28],
    ]);
    expect(result.unplaced).toMatchObject([{ id: "a", remainingMin: 30 }]);
  });

  test("free time past the cutoff doesn't hide a deadline at risk", () => {
    const result = plan(
      input({
        latestEndMs: at(28, 10),
        work: [{ id: "a", title: "A", remainingMin: 120, deadline: "2026-10-28" }],
      }),
    );
    expect(result.risks).toEqual([
      { deadline: "2026-10-28", workMin: 120, freeMin: 60, ids: ["a"] },
    ]);
  });

  test("an item's own cutoff before its deadline is a risk, and counts against others", () => {
    const own = { id: "a", title: "A", remainingMin: 120, latestEndMs: at(28, 10) };
    expect(plan(input({ work: [{ ...own, deadline: "2026-10-28" }] })).risks).toEqual([
      { deadline: "2026-10-28", workMin: 120, freeMin: 60, ids: ["a"] },
    ]);
    // Each fits alone, but both must happen on the 28th.
    const work = [
      { ...own, latestEndMs: at(28, 11), deadline: "2026-10-30" },
      { id: "b", title: "B", remainingMin: 420, deadline: "2026-10-28" },
    ];
    expect(plan(input({ work })).risks).toEqual([
      { deadline: "2026-10-28", workMin: 540, freeMin: 480, ids: ["b", "a"] },
    ]);
  });

  test("deadlines past the horizon still count only the work due by each", () => {
    const work = [
      { id: "a", title: "A", remainingMin: 600, deadline: "2026-11-10" },
      { id: "b", title: "B", remainingMin: 600, deadline: "2026-11-20" },
    ];
    expect(plan(input({ horizonDays: 1, work })).risks).toEqual([
      { deadline: "2026-11-10", workMin: 600, freeMin: 480, ids: ["a"] },
      { deadline: "2026-11-20", workMin: 1200, freeMin: 480, ids: ["a", "b"] },
    ]);
  });

  test("pinned time is taken, and a previous placement on it moves even when frozen", () => {
    const previous = [
      { id: "a", start: at(28, 9), end: at(28, 10), reason: "" },
      { id: "b", start: at(28, 15), end: at(28, 16), reason: "" },
    ];
    const work = [
      { id: "a", title: "A", remainingMin: 60 },
      { id: "b", title: "B", remainingMin: 60 },
    ];
    const taken = [
      { start: at(28, 9, 30), end: at(28, 11) },
      { start: at(28, 15, 30), end: at(28, 16) },
    ];
    for (const key of ["pinned", "busy"] as const) {
      const result = plan(input({ frozenMin: 90, previous, work, [key]: taken }));
      expect(times(result)).toEqual([
        ["a", "11:00", "12:00", 28],
        ["b", "12:00", "13:00", 28],
      ]);
    }
  });

  test("a previous placement outside the limits isn't reused", () => {
    const previous = [
      { id: "a", start: at(28, 9), end: at(28, 10), reason: "" },
      { id: "b", start: at(28, 15), end: at(28, 16), reason: "" },
    ];
    const work = previous.map(({ id }) => ({ id, title: id, remainingMin: 60 }));
    const limits = { earliestStartMs: at(28, 12), latestEndMs: at(28, 15) };
    for (const frozenMin of [0, 600]) {
      const { placements } = plan(input({ frozenMin, previous, work, ...limits }));
      expect(placements.every((each) => each.start >= at(28, 12) && each.end <= at(28, 15))).toBe(
        true,
      );
      expect(placements.some((each) => each.id === "b" && each.start === at(28, 15))).toBe(false);
    }
  });
});

describe("cutoffs without a deadline", () => {
  test("an item with a hard cutoff goes before one that can wait", () => {
    const result = plan(
      input({
        work: [
          { id: "a", title: "Any time", remainingMin: 60 },
          { id: "z", title: "By 10", remainingMin: 60, latestEndMs: at(28, 10) },
        ],
      }),
    );
    expect(times(result)).toEqual([
      ["z", "09:00", "10:00", 28],
      ["a", "10:00", "11:00", 28],
    ]);
    expect(result.unplaced).toEqual([]);
    expect(result.risks).toEqual([]);
  });

  test("it is a risk on the cutoff's day, and counts against that day's deadlines", () => {
    const cut = { id: "a", title: "A", remainingMin: 120, latestEndMs: at(28, 10) };
    expect(plan(input({ work: [cut] })).risks).toEqual([
      { deadline: "2026-10-28", workMin: 120, freeMin: 60, ids: ["a"] },
    ]);
    const work = [
      { ...cut, remainingMin: 60 },
      { id: "b", title: "B", remainingMin: 450, deadline: "2026-10-28" },
    ];
    expect(plan(input({ work })).risks).toMatchObject([{ workMin: 510, freeMin: 480 }]);
    // Midnight ends the 28th; it isn't on the 29th.
    const midnight = { ...cut, remainingMin: 600, latestEndMs: at(29, 0) };
    expect(plan(input({ work: [midnight] })).risks).toMatchObject([{ deadline: "2026-10-28" }]);
  });

  test("a plan-wide cutoff doesn't make undated work due", () => {
    const work = [{ id: "a", title: "A", remainingMin: 120 }];
    expect(plan(input({ latestEndMs: at(28, 10), work })).risks).toEqual([]);
  });
});

test("orderKey settles ties, whatever the ids", () => {
  const work = (first: string, second: string) => [
    { id: second, title: "Second", remainingMin: 60, orderKey: 10 },
    { id: first, title: "First", remainingMin: 60, orderKey: 9 },
  ];
  for (const [first, second] of [
    ["a", "b"],
    ["b", "a"],
  ] as const)
    expect(plan(input({ work: work(first, second) })).placements.map(({ id }) => id)).toEqual([
      first,
      second,
    ]);
});

test("plans made in steps are checked together, each in its own horizon", () => {
  const item = (id: string, day: string) => ({
    id,
    title: id,
    remainingMin: 300,
    deadline: `2026-10-${day}`,
  });
  const [a, b] = [item("a", "28"), item("b", "29")];
  const both = [
    input({ horizonDays: 1, work: [a, item("c", "28")] }),
    input({ horizonDays: 2, work: [b] }),
  ];
  expect(combinedRisks(both)).toEqual([
    { deadline: "2026-10-28", workMin: 600, freeMin: 480, ids: ["a", "c"] },
  ]);
});

test("zone conversions grow with the days planned, not with every pair of items", () => {
  const days = Array.from({ length: 40 }, (_, at) => new Date(Date.UTC(2026, 9, 28 + at)));
  const day = (date?: Date) => date?.toISOString().slice(0, 10);
  const work = days.slice(0, 35).map((start, at) => ({
    id: `t${at}`,
    title: "T",
    remainingMin: 300,
    startDay: day(start),
    deadline: day(days[at + 4]),
  }));
  const convert = spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
  try {
    plan(input({ timeZone: "America/Los_Angeles", horizonDays: 45, work }));
    // About 45 days, each with a few boundaries, at some seven calls each.
    expect(convert.mock.calls.length).toBeGreaterThan(0);
    expect(convert.mock.calls.length).toBeLessThan(2_000);
  } finally {
    convert.mockRestore();
  }
});

describe("in another time zone", () => {
  const timeZone = "America/Los_Angeles";
  const all = (startMin: number, endMin: number) =>
    Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((day) => [day, [{ startMin, endMin }]]));
  const starts = (result: ReturnType<typeof plan>) =>
    result.placements.map((each) => new Date(each.start).toISOString());

  test("the tests run in UTC, as Convex does", () => {
    expect(new Date(2026, 9, 28).getTimezoneOffset()).toBe(0);
  });

  test("today, weekdays, start days and working hours are the zone's", () => {
    // Tuesday 20:00 in Los Angeles, already Wednesday in UTC.
    const evening = new Date("2026-10-28T03:00:00Z");
    const result = plan(
      input({
        now: evening,
        timeZone,
        horizonDays: 2,
        // Tuesday until 22:00 and Wednesday from 9:00.
        workingHours: {
          2: [{ startMin: 540, endMin: 1320 }],
          3: [{ startMin: 540, endMin: 1020 }],
        },
        work: [
          { id: "a", title: "A", remainingMin: 60 },
          { id: "b", title: "B", remainingMin: 60, startDay: "2026-10-28" },
        ],
      }),
    );
    expect(starts(result)).toEqual(["2026-10-28T03:00:00.000Z", "2026-10-28T16:00:00.000Z"]);
  });

  test("working hours keep their clock time across both DST changes", () => {
    const daily = (now: string) =>
      starts(
        plan(
          input({
            now: new Date(now),
            timeZone,
            horizonDays: 3,
            workingHours: all(540, 600),
            work: [{ id: "a", title: "A", remainingMin: 180, maxChunkMin: 60 }],
          }),
        ),
      );
    // Clocks go back on Sunday, Nov 1, and forward on Sunday, Mar 8.
    expect(daily("2026-10-31T14:00:00Z")).toEqual([
      "2026-10-31T16:00:00.000Z",
      "2026-11-01T17:00:00.000Z",
      "2026-11-02T17:00:00.000Z",
    ]);
    expect(daily("2026-03-07T14:00:00Z")).toEqual([
      "2026-03-07T17:00:00.000Z",
      "2026-03-08T16:00:00.000Z",
      "2026-03-09T16:00:00.000Z",
    ]);
  });

  test("a window across the change is as long as it really is", () => {
    const placed = (now: string) =>
      plan(
        input({
          now: new Date(now),
          timeZone,
          horizonDays: 1,
          workingHours: all(60, 240),
          work: [{ id: "a", title: "A", remainingMin: 600 }],
        }),
      ).placements.reduce((total, each) => total + (each.end - each.start) / 60_000, 0);
    // 1:00 to 4:00 is two hours when clocks go forward, four when they go back.
    expect(placed("2026-03-08T08:30:00Z")).toBe(120);
    expect(placed("2026-11-01T07:30:00Z")).toBe(240);
  });

  test("cutoffs are named in the zone's time", () => {
    const result = plan(
      input({
        timeZone,
        now: new Date("2026-10-28T15:00:00Z"),
        latestEndMs: Date.parse("2026-10-28T17:00:00Z"),
        work: [{ id: "a", title: "A", remainingMin: 120 }],
      }),
    );
    expect(result.unplaced[0]?.reason).toBe(
      "Not enough free time before the 2026-10-28 10:00 cutoff",
    );
  });
});

test("subtract cuts intervals", () => {
  expect(subtract([{ start: 0, end: 10 }], [{ start: 3, end: 5 }])).toEqual([
    { start: 0, end: 3 },
    { start: 5, end: 10 },
  ]);
});
