import { describe, expect, test } from "bun:test";
import type { McpScope } from "@cal/intents";
import { handleMcpMessage, type MeetingsBackend, type TranscriptSegment } from "../src";
import { call, la, local, MemoryBackend, refusal, request, serverFor, toolNames } from "./helpers";

const SUMMARIES = ["list_meeting_notes", "get_meeting_notes", "search_meetings"];
const TRANSCRIPTS = ["get_meeting_transcript", "search_transcripts"];
const info = { id: "m", title: "Planning", startedAt: Date.parse(la("09:00")), durationMs: 1.8e6 };

function meetings(
  segments: TranscriptSegment[] = [],
  over: Partial<MeetingsBackend> = {},
): MeetingsBackend {
  // As a careless backend might return them.
  const leaky = { ...info, audioPath: "/Users/x/audio.caf", segments };
  const many = <T>(item: T) => Array.from({ length: 99 }, () => item);
  return {
    enabled: true,
    allowTranscripts: true,
    listNotes: async () => many({ ...leaky, summary: "word ".repeat(500) }),
    getNotes: async (id) =>
      id === "m"
        ? { ...leaky, markdown: "é".repeat(20_000), structured: { overview: "Short" } }
        : undefined,
    searchNotes: async () => many({ ...leaky, excerpt: "x".repeat(5_000) }),
    getTranscript: async (id, { offset, limit }) =>
      id === "m"
        ? {
            ...leaky,
            total: segments.length,
            segments: segments.slice(offset, offset + limit),
          }
        : undefined,
    searchTranscripts: async () =>
      many({
        ...leaky,
        segment: { speaker: "remote" as const, startMs: 0, endMs: 1, text: "y".repeat(5_000) },
      }),
    ...over,
  };
}

const withMeetings = (value: MeetingsBackend, origin: "local_mcp" | "remote_mcp" = "local_mcp") => {
  const backend = new MemoryBackend();
  backend.meetings = value;
  backend.origin = origin;
  return backend;
};
const offered = async (backend: MemoryBackend) =>
  (await toolNames(backend)).filter((name) => [...SUMMARIES, ...TRANSCRIPTS].includes(name));
const speech = (count: number, text: string): TranscriptSegment[] =>
  Array.from({ length: count }, (_, at) => ({
    speaker: at % 2 ? "remote" : "you",
    startMs: at * 1000,
    endMs: at * 1000 + 900,
    text,
  }));

describe("what is offered", () => {
  test("nothing unless turned on, and transcripts only on the Mac that has them", async () => {
    expect(await offered(new MemoryBackend())).toEqual([]);
    expect(await offered(withMeetings(meetings([], { enabled: false })))).toEqual([]);
    expect(await offered(withMeetings(meetings([], { allowTranscripts: false })))).toEqual(
      SUMMARIES,
    );
    expect(await offered(withMeetings(meetings(), "remote_mcp"))).toEqual(SUMMARIES);
    expect(await offered(withMeetings(meetings()))).toEqual([...SUMMARIES, ...TRANSCRIPTS]);
  });

  test("a hidden tool can't be called by name", async () => {
    const response = await handleMcpMessage(
      serverFor(withMeetings(meetings(), "remote_mcp")),
      request("tools/call", { name: "get_meeting_transcript", arguments: { meetingId: "m" } }),
      local,
    );
    expect(response).toMatchObject({ error: { code: -32602 } });
  });

  test("summaries and transcripts are separate scopes", async () => {
    const server = serverFor(withMeetings(meetings()));
    const missing = async (name: string, scopes: McpScope[]) => {
      const message = request("tools/call", { name, arguments: { meetingId: "m", query: "x" } });
      const response = await handleMcpMessage(server, message, { scopes });
      return response && "error" in response ? response.error.data?.missingScopes : undefined;
    };
    for (const name of SUMMARIES)
      expect(await missing(name, ["tasks:read", "meetings:transcripts:read"])).toEqual([
        "meetings:read",
      ]);
    for (const name of TRANSCRIPTS)
      expect(await missing(name, ["meetings:read"])).toEqual(["meetings:transcripts:read"]);
  });
});

describe("what is returned", () => {
  test("summaries are bounded and carry nothing else", async () => {
    const backend = withMeetings(meetings(speech(3, "Said aloud")));
    const { meetings: listed } = await call<{ meetings: { preview: string }[] }>(
      backend,
      "list_meeting_notes",
      { limit: 5 },
    );
    expect(listed).toHaveLength(5);
    expect(listed[0]).toMatchObject({ meetingId: "m", startedAt: la("09:00"), durationMin: 30 });
    expect(listed[0]?.preview.length).toBe(300);
    const notes = await call<{ markdown: string }>(backend, "get_meeting_notes", {
      meetingId: "m",
    });
    expect(notes).toMatchObject({ truncated: true, summary: { overview: "Short" } });
    expect(notes.markdown).toBe("é".repeat(16 * 1024));
    const found = await call<{ matches: { excerpt: string }[] }>(backend, "search_meetings", {
      query: "plan",
    });
    expect(found.matches).toHaveLength(10);
    expect(found.matches[0]?.excerpt.length).toBe(500);
    expect(JSON.stringify([listed, notes, found])).not.toMatch(/audio|Said aloud/);
    expect(await refusal(backend, "get_meeting_notes", { meetingId: "none" })).toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("a summary's data is copied field by field, and only on the Mac", async () => {
    const secret = "Said aloud";
    const structured = {
      overview: "Short",
      sections: [{ heading: "Plan", bullets: ["Ship"], segments: [{ text: secret }] }],
      decisions: [{ summary: "Go", evidenceSegmentIds: [1], quote: secret }],
      openQuestions: [{ question: "When?", evidenceSegmentIds: [2] }],
      segments: [{ text: secret }],
      audioDir: "/Users/x/audio",
      other: { segments: [{ text: secret }] },
    };
    const get = async (value: unknown, origin?: "remote_mcp") => {
      const getNotes = async () => ({ ...info, markdown: "# Plan", structured: value });
      const backend = withMeetings(meetings([], { getNotes }), origin);
      return call(backend, "get_meeting_notes", { meetingId: "m" });
    };
    const notes = await get(structured);
    expect(notes.summary).toEqual({
      overview: "Short",
      sections: [{ heading: "Plan", bullets: ["Ship"] }],
      decisions: [{ summary: "Go" }],
      openQuestions: [{ question: "When?" }],
    });
    const remote = await get(structured, "remote_mcp");
    expect(remote).toMatchObject({ markdown: "# Plan" });
    expect(remote).not.toHaveProperty("summary");
    expect(JSON.stringify([notes, remote])).not.toMatch(
      /Said aloud|segments|audio|evidence|structured/i,
    );
    // Data of another shape, or too much of it, is left out whole.
    for (const bad of [
      { segments: [{ text: secret }] },
      { overview: { text: secret } },
      { overview: "Short", sections: [{ heading: "x", bullets: [{ text: secret }] }] },
      { overview: "x".repeat(40_000) },
      secret,
    ])
      expect(await get(bad)).not.toHaveProperty("summary");
  });

  interface Page {
    segments: { speaker: string; text: string }[];
    nextOffset?: number;
  }
  const page = (backend: MemoryBackend, args: object) =>
    call<Page>(backend, "get_meeting_transcript", { meetingId: "m", ...args });

  test("transcripts come in pages that together are the whole", async () => {
    const backend = withMeetings(meetings(speech(120, "Hello")));
    const first = await page(backend, { limit: 100 });
    expect(first).toMatchObject({ total: 120, nextOffset: 100 });
    expect(first.segments.slice(0, 2)).toMatchObject([{ speaker: "You" }, { speaker: "Remote" }]);
    const rest = await page(backend, { offset: first.nextOffset, limit: 100 });
    expect(rest.segments).toHaveLength(20);
    expect(rest).not.toHaveProperty("nextOffset");
    expect(JSON.stringify(first)).not.toContain("audio");
    expect(
      await refusal(backend, "get_meeting_transcript", { meetingId: "m", limit: 101 }),
    ).toMatchObject({ code: "INVALID_INPUT" });
  });

  test("a page of long speech stops at 24 KiB", async () => {
    const backend = withMeetings(meetings(speech(10, "z".repeat(10_000))));
    expect(await page(backend, {})).toMatchObject({ nextOffset: 2 });
    const huge = await page(withMeetings(meetings(speech(2, "z".repeat(50_000)))), {});
    expect(huge.nextOffset).toBe(1);
    expect(huge.segments[0]?.text.length).toBe(24 * 1024);
  });

  test("transcript matches are short excerpts", async () => {
    const { matches } = await call<{ matches: { text: string }[] }>(
      withMeetings(meetings()),
      "search_transcripts",
      { query: "yes", limit: 25 },
    );
    expect(matches).toHaveLength(25);
    expect(matches[0]).toMatchObject({ meetingId: "m", speaker: "Remote" });
    expect(matches[0]?.text.length).toBe(500);
  });
});
