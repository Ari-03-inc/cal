import { describe, expect, test } from "bun:test";
import { AiError, parseSseStream, type SseEvent } from "../src";
import { rejection, streamOf } from "./helpers";

async function all(body: ReadableStream<Uint8Array>, signal?: AbortSignal) {
  const events: SseEvent[] = [];
  for await (const event of parseSseStream(body, signal)) events.push(event);
  return events;
}
const data = async (...chunks: (string | Uint8Array)[]) =>
  (await all(streamOf(...chunks))).map((event) => event.data);

describe("parseSseStream", () => {
  test("joins characters split between chunks", async () => {
    const bytes = new TextEncoder().encode("data: café 📅 日本\n\n");
    expect(await data(...[...bytes].map((byte) => new Uint8Array([byte])))).toEqual([
      "café 📅 日本",
    ]);
  });

  test("reads \\n, \\r\\n and \\r line ends, split anywhere", async () => {
    expect(
      await data("data: a\n\ndata: b\r\n\r\ndata: c\r\rdata: d\r", "\n\r", "\ndata: e\n\n"),
    ).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("a line ending in \\r completes without waiting for the next chunk", async () => {
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode("data: now\r\n\r")),
    });
    const events = parseSseStream(body);
    expect((await events.next()).value).toEqual({ data: "now" });
    await events.return();
  });

  test("joins data lines and keeps the event's name and id", async () => {
    expect(await all(streamOf("event: note\nid: 7\ndata: one\ndata:two\ndata\n\n"))).toEqual([
      { event: "note", id: "7", data: "one\ntwo\n" },
    ]);
  });

  test("skips comments and events without data", async () => {
    expect(await data(": keep-alive\n\nevent: ping\n\ndata: x\n: note\n\n")).toEqual(["x"]);
  });

  test("stops at [DONE], and gives a last event with no blank line after it", async () => {
    expect(await data("data: a\n\ndata: [DONE]\n\ndata: b\n\n")).toEqual(["a"]);
    expect(await data("data: a\n\ndata: b")).toEqual(["a", "b"]);
  });

  test("aborting ends a read that is waiting, and closes the body", async () => {
    let closed = false;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode("data: a\n\n")),
      cancel: () => {
        closed = true;
      },
    });
    const abort = new AbortController();
    const events = parseSseStream(body, abort.signal);
    await events.next();
    const waiting = rejection(events.next());
    abort.abort();
    expect(await waiting).toMatchObject({ code: "cancelled" });
    expect(closed).toBe(true);
  });

  test("an already aborted signal reads nothing", async () => {
    const error = await rejection(all(streamOf("data: a\n\n"), AbortSignal.abort()));
    expect(error).toBeInstanceOf(AiError);
    expect(error).toMatchObject({ code: "cancelled" });
  });

  test("a dropped connection is a network error", async () => {
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.error(new Error("socket")),
    });
    expect(await rejection(all(body))).toMatchObject({ code: "network" });
  });
});
