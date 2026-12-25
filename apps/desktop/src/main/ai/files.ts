import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

// The JSON in `file`, or undefined when it's missing or damaged.
export function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

// The JSON in `file`, or undefined when there is no such file. Anything else that keeps it from
// being read throws, for files that must not be mistaken for empty and written over.
export function readJsonFileStrictly(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
  return JSON.parse(text);
}

// Replaces `file` in one step, readable only by this user: a crash leaves the old file or
// the new one, never half of either.
export function writeJsonFile(file: string, value: unknown) {
  // Always a new file ("wx"), so `mode` counts and nobody else has it open.
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}
