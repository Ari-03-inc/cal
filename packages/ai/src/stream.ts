import { AiError } from "./errors";

export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

/**
 * Reads server-sent events from a response body until it ends or sends `[DONE]`. Chunks
 * may split anywhere, inside a character or a line ending included. Throws "cancelled" as
 * soon as `signal` aborts, and "network" if the connection drops.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent, void, undefined> {
  if (signal?.aborted) {
    await body.cancel().catch(() => undefined);
    throw new AiError("cancelled");
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // Cancelling ends a read that is waiting for more.
  const stop = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener("abort", stop, { once: true });

  let buffer = "";
  // The last chunk ended in \r, so a \n opening the next one belongs to the same line end.
  let afterCr = false;
  let data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;

  // The event that a blank line completes; one without data is dropped.
  const take = (): SseEvent | undefined => {
    const done = data.length
      ? {
          data: data.join("\n"),
          ...(event !== undefined && { event }),
          ...(id !== undefined && { id }),
        }
      : undefined;
    data = [];
    event = undefined;
    return done;
  };
  const readLine = (line: string) => {
    if (line === "") return take();
    const colon = line.indexOf(":");
    // A line starting with a colon is a comment, sent to keep the connection open.
    if (colon === 0) return undefined;
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
    else if (field === "id") id = value;
    return undefined;
  };

  try {
    for (;;) {
      const chunk = await reader.read().catch(() => {
        throw new AiError(signal?.aborted ? "cancelled" : "network");
      });
      if (signal?.aborted) throw new AiError("cancelled");
      let text = chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      if (afterCr && text) {
        if (text.startsWith("\n")) text = text.slice(1);
        afterCr = false;
      }
      if (text.endsWith("\r")) afterCr = true;
      const lines = (buffer + text).split(/\r\n|\n|\r/);
      buffer = lines.pop() ?? "";
      // Some servers leave out the last blank line.
      if (chunk.done) lines.push(buffer, "");
      for (const line of lines) {
        const complete = readLine(line);
        if (!complete) continue;
        if (complete.data === "[DONE]") return;
        yield complete;
        if (signal?.aborted) throw new AiError("cancelled");
      }
      if (chunk.done) return;
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
  }
}
