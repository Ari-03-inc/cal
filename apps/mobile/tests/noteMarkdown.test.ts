import { expect, test } from "bun:test";
import { renderMeetingNotesMarkdown, truncateSyncedMarkdown } from "@cal/ai";
import { noteBlocks } from "../src/lib/noteMarkdown";

const markdown = renderMeetingNotesMarkdown(
  {
    overview: "We met.\nIt was short.",
    sections: [{ heading: "Done", bullets: ["Shipped #42"] }],
    decisions: [{ summary: "Go", evidenceSegmentIds: [1] }],
    openQuestions: [],
    actions: [],
    followUps: [],
  },
  [{ id: 1, startMs: 65_000 }],
  { title: "Standup", when: "October 28, 2026", templateName: "General" },
);

test("reads what the Mac writes, without the title and date the sheet shows itself", () => {
  expect(noteBlocks(markdown)).toEqual([
    { kind: "paragraph", text: "We met.\nIt was short." },
    { kind: "heading", text: "Done" },
    { kind: "bullet", text: "Shipped #42" },
    { kind: "heading", text: "Decisions" },
    { kind: "bullet", text: "Go (01:05)" },
  ]);
});

test("says when a summary was shortened, and shows anything else as text", () => {
  const long = truncateSyncedMarkdown(`${markdown}\n${"- more\n".repeat(200)}`, 600);
  expect(noteBlocks(long).at(-1)).toEqual({ kind: "remark", text: "Shortened to fit." });
  expect(noteBlocks("| a | b |\n<b>x</b>")).toEqual([
    { kind: "paragraph", text: "| a | b |\n<b>x</b>" },
  ]);
  expect(noteBlocks("")).toEqual([]);
});
