#!/usr/bin/env bun
/*
 * A stand-in for the calaudio helper: the same protocol, with odd behavior on request. For
 * tests/calaudio.test.ts by default. With FAKE_CALAUDIO_RECORDS set it is a well-behaved
 * recorder instead, for tests/meetingsLifecycle.test.ts, which plays a script (below).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const send = (message: object) => process.stdout.write(`${JSON.stringify(message)}\n`);

const levels = { event: "levels", mic: 0.5, app: 0.25, elapsedMs: 100 };

/*
 * The recorder. It keeps a manifest in the recording's directory, a second long per start,
 * and answers like calaudio. `start`'s micUid can be a JSON script: `events` to send once
 * started, whether to `die` after them, and an error code to fail `start` or `stop` with.
 * "timeout" never answers; "silent" does as asked but never answers; "late" stops only
 * once its status has been asked for twice more, with only the "stopped" event to say so.
 */
interface Script {
  events?: object[];
  die?: boolean;
  startFails?: string;
  stopFails?: string;
  // What a stop saved; 1000 unless given.
  durationMs?: number;
}
let run: { dir: string; paused: boolean; micMuted: boolean; script: Script } | undefined;
// Carries out a "late" stop, and how often the status was asked for since.
let lateStop: { finish: () => void; asked: number } | undefined;
const segment = {
  track: "mic",
  index: 1,
  file: "mic-0001.wav",
  startOffsetMs: 0,
  endOffsetMs: 1000,
  durationMs: 1000,
  sampleCount: 16_000,
};
const manifest = (state: string) => ({
  version: 1,
  state,
  sampleRate: 16_000,
  startedAt: "2026-10-28T17:40:00Z",
  durationMs: 1000,
  tracks: ["mic", "app"],
  pauses: [{ atMs: 500, durationMs: 4000 }],
  segments: [segment],
});
const save = (dir: string, state: string) =>
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest(state)));

function record(id: number, method: string, params: Record<string, unknown>) {
  const fail = (code: string) => send({ id, error: code, code });
  const status = () => ({
    state: !run ? "idle" : run.paused ? "paused" : "recording",
    elapsedMs: run ? 1000 : 0,
    micMuted: run?.micMuted ?? false,
  });
  switch (method) {
    case "permissions":
    case "requestMicAccess": {
      const microphone = process.env.FAKE_CALAUDIO_MIC ?? "authorized";
      return send({ id, result: { microphone, asked: method === "requestMicAccess" } });
    }
    case "start": {
      if (run) return fail("already_recording");
      const script: Script = params.micUid ? JSON.parse(String(params.micUid)) : {};
      if (script.startFails === "timeout") return;
      if (script.startFails && script.startFails !== "silent") return fail(script.startFails);
      const dir = String(params.outputDir);
      mkdirSync(dir);
      save(dir, "recording");
      run = { dir, paused: false, micMuted: false, script };
      if (script.startFails === "silent") return;
      send({ id, result: { ...status(), elapsedMs: 0, micDevice: "Fake Mic", params } });
      // Like the first levels, a moment after the reply.
      setTimeout(() => {
        for (const event of script.events ?? []) send(event);
        if (script.die) process.exit(1);
      }, 20);
      return;
    }
    case "pause":
    case "resume":
    case "setMicMuted":
      if (!run) return fail("not_recording");
      if (method === "setMicMuted") run.micMuted = params.muted === true;
      else run.paused = method === "pause";
      return send({ id, result: status() });
    case "stop": {
      if (!run) return fail("not_recording");
      const { dir, script } = run;
      if (script.stopFails === "timeout") {
        // Only the first time.
        script.stopFails = undefined;
        return;
      }
      const { durationMs = 1000 } = script;
      const manifestPath = join(dir, "manifest.json");
      if (script.stopFails === "late") {
        const finish = () => {
          run = undefined;
          save(dir, "stopped");
          send({ event: "stopped", manifestPath, durationMs });
        };
        lateStop = { finish, asked: 0 };
        return;
      }
      run = undefined;
      if (script.stopFails) return fail(script.stopFails);
      save(dir, "stopped");
      send({ event: "stopped", manifestPath, durationMs });
      return send({ id, result: { manifestPath, durationMs } });
    }
    case "status":
      send({ id, result: status() });
      // The first is Cal's own, on giving up on the stop.
      if (lateStop && ++lateStop.asked === 2) lateStop.finish();
      return;
    case "recover": {
      // Like calaudio, it wants the directory, which must hold a manifest.
      const file = join(String(params.outputDir), "manifest.json");
      if (!existsSync(file)) return fail("failed");
      return send({
        id,
        result: { ...JSON.parse(readFileSync(file, "utf8")), state: "recovered" },
      });
    }
  }
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const { id, method, params } = JSON.parse(line);
    if (process.env.FAKE_CALAUDIO_RECORDS) return record(id, method, params);
    switch (method) {
      case "start":
        process.stdout.write("not json\nnull\n");
        send({ event: "mystery" });
        send({ ...levels, paused: false, micMuted: false });
        send({ event: "silent", track: "app", reason: "no_signal" });
        send({ event: "recovered", track: "app", kind: "silent" });
        send({ event: "overflow", track: "app", droppedFrames: 512 });
        send({ id, result: { state: "recording", elapsedMs: 0, params } });
        break;
      case "pause":
        // Dies without answering.
        process.exit(1);
        break;
      case "stop":
        send({ id, error: "not recording", code: "not_recording" });
        break;
      case "recover":
        send({ id, error: "disk full", code: "storage_failed", manifestPath: "/m.json" });
        break;
      case "cancel":
        // Answers after all, too late.
        send({ id: params.id, result: "late" });
        send({ event: "routeChanged", deviceName: `cancelled ${params.id}` });
        break;
      case "resume":
        // Never answers.
        break;
      default:
        send({ id, result: { pid: process.pid } });
    }
  })
  .on("close", () => {
    if (process.env.FAKE_CALAUDIO_RECORDS) {
      if (run) save(run.dir, "stopped");
      process.exit(0);
    }
    send({ event: "stopped", manifestPath: "/r/a/manifest.json", durationMs: 100 });
    if (process.env.FAKE_CALAUDIO_HANGS) setInterval(() => {}, 1000);
    else process.exit(0);
  });
