/*
 * What Cal's socket server (main/mcp/socket.ts) and the stdio adapter (stdio.ts) share. The
 * adapter ships as one file that any Node runs, so nothing here may import more than Node.
 */

export const SOCKET_NAME = "cal-mcp.sock";
export const TOKEN_NAME = "mcp.token";
// What the server writes to it: 32 random bytes in hex.
export const TOKEN_FORMAT = /^[0-9a-f]{64}$/;
export const TOKEN_BYTES = 64;
// The longest request line.
export const MAX_LINE_BYTES = 1024 * 1024;

// The JSON-RPC error for a Cal that isn't there to answer, or not for this request any more.
export const UNAVAILABLE = -32001;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Splits a byte stream into lines. Not node:readline, which also breaks at U+2028 and
 * U+2029: JSON may have those inside a string. A line over `maxBytes` is dropped, with one
 * call to `onTooLong`, and reading goes on after it.
 */
export function lineReader(
  maxBytes: number,
  onLine: (line: string) => void,
  onTooLong: () => void,
): (chunk: Uint8Array) => void {
  let parts: Uint8Array[] = [];
  let size = 0;
  let skipping = false;
  const add = (part: Uint8Array) => {
    if (skipping) return;
    size += part.length;
    if (size <= maxBytes) {
      parts.push(part);
      return;
    }
    skipping = true;
    parts = [];
    onTooLong();
  };
  return (chunk) => {
    let from = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, from)) {
      add(chunk.subarray(from, end));
      from = end + 1;
      const line = skipping ? "" : Buffer.concat(parts).toString("utf8").trim();
      parts = [];
      size = 0;
      skipping = false;
      if (line) onLine(line);
    }
    if (from < chunk.length) add(chunk.subarray(from));
  };
}
