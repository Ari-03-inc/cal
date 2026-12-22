/*
 * Reads the Markdown a synced meeting summary is written in (`renderMeetingNotesMarkdown` in
 * @cal/ai): headings, bullets and paragraphs. Anything else in it is shown as plain text.
 */

export type NoteBlock =
  | { kind: "heading"; text: string }
  | { kind: "bullet"; text: string }
  | { kind: "paragraph"; text: string }
  // A line set apart in italics, such as "Shortened to fit."
  | { kind: "remark"; text: string };

// The title and date the summary opens with are left out: the sheet shows its own.
export function noteBlocks(markdown: string): NoteBlock[] {
  const lines = markdown.split(/\r?\n/).map((line) => line.trim());
  const blocks: NoteBlock[] = [];
  let opening = true;
  // Whether the next plain line carries on the paragraph before it.
  let open = false;
  for (const line of lines) {
    if (line === "") {
      open = false;
      continue;
    }
    const remark = /^_(.+)_$/.exec(line)?.[1];
    if (opening) {
      if (line.startsWith("# ")) continue;
      opening = false;
      if (remark !== undefined) continue;
    }
    const heading = /^#{1,6}\s+(.+)$/.exec(line)?.[1];
    const bullet = /^[-*]\s+(.+)$/.exec(line)?.[1];
    const last = blocks.at(-1);
    if (heading !== undefined) blocks.push({ kind: "heading", text: heading });
    else if (bullet !== undefined) blocks.push({ kind: "bullet", text: bullet });
    else if (remark !== undefined) blocks.push({ kind: "remark", text: remark });
    else if (open && last?.kind === "paragraph") last.text += `\n${line}`;
    else blocks.push({ kind: "paragraph", text: line });
    open = blocks.at(-1)?.kind === "paragraph";
  }
  return blocks;
}
