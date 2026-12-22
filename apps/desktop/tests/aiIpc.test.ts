import { expect, test } from "bun:test";
import type { IpcMainInvokeEvent } from "electron";
import type { AiService } from "../src/main/ai";
import { registerAiIpc } from "../src/main/ai/ipc";
import type { AiReply } from "../src/shared/api";

function setup() {
  const asked: string[] = [];
  const service = {
    state: () => asked.push("state"),
    disconnect: async (id: string) => asked.push(`disconnect ${id}`),
  } as unknown as AiService;
  let handler: ((event: IpcMainInvokeEvent, call: unknown) => Promise<AiReply>) | undefined;
  registerAiIpc((_channel, fn) => {
    handler = fn;
  }, service);
  const send = (call: unknown) => handler?.({ sender: {} } as IpcMainInvokeEvent, call);
  return { asked, send };
}

test("a call that isn't one is answered with an error", async () => {
  const { asked, send } = setup();
  for (const call of [undefined, null, "state", [], {}, { method: "state" }])
    expect(await send(call)).toEqual({
      ok: false,
      error: { code: "provider_error", message: "Invalid AI call." },
    });
  expect(await send({ method: "state", args: "none" })).toMatchObject({ ok: false });
  expect(asked).toEqual([]);
});

test("so is a method there isn't", async () => {
  const { send } = setup();
  for (const method of ["dispose", "constructor", undefined, 3])
    expect(await send({ method, args: [] })).toEqual({
      ok: false,
      error: { code: "provider_error", message: "Unknown AI method." },
    });
});

test("a good call reaches the service", async () => {
  const { asked, send } = setup();
  expect(await send({ method: "disconnect", args: ["c"] })).toEqual({ ok: true, value: 1 });
  expect(asked).toEqual(["disconnect c"]);
});
