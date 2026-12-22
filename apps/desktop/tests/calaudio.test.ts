import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CalAudio, type CalAudioEvent } from "../src/main/calaudio";

const FAKE = join(import.meta.dir, "fakeCalaudio.ts");
const REAL = join(import.meta.dir, "../native/calaudio/.build/release/calaudio");

// Recordings directories, and one that is nobody's business.
const base = mkdtempSync(join(tmpdir(), "calaudio-test-"));
const ROOT = join(base, "recordings");
const OUTSIDE = join(base, "outside");
beforeAll(() => {
  mkdirSync(ROOT);
  mkdirSync(join(OUTSIDE, "meeting"), { recursive: true });
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const open: CalAudio[] = [];
function client(binary = FAKE, root = ROOT, timeouts?: ConstructorParameters<typeof CalAudio>[2]) {
  const audio = new CalAudio(binary, root, timeouts);
  const events: CalAudioEvent[] = [];
  audio.onEvent((event) => events.push(event));
  open.push(audio);
  return { audio, events };
}
afterEach(async () => {
  await Promise.all(open.splice(0).map((audio) => audio.close(500)));
});

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: { code?: string }) => error.code,
  );

test("matches replies to requests and passes on known events only", async () => {
  const { audio, events } = client();
  const target = { kind: "app", pid: 12, bundleId: "us.zoom.xos" } as const;
  const [started, status] = await Promise.all([
    audio.start({ outputDir: `${ROOT}/a`, target, micMuted: true }),
    audio.status(),
  ]);
  expect(started).toMatchObject({
    state: "recording",
    params: { outputDir: `${ROOT}/a`, rootDir: ROOT, target, micMuted: true },
  });
  expect(status).toHaveProperty("pid");
  expect(events).toEqual([
    { event: "levels", mic: 0.5, app: 0.25, elapsedMs: 100, paused: false, micMuted: false },
    { event: "silent", track: "app", reason: "no_signal" },
    { event: "recovered", track: "app", kind: "silent" },
    { event: "overflow", track: "app", droppedFrames: 512 },
  ]);
});

test("an error reply rejects with the helper's code", async () => {
  const { audio } = client();
  await expect(audio.stop()).rejects.toMatchObject({
    message: "not recording",
    code: "not_recording",
  });
  await expect(audio.recover(`${ROOT}/a`)).rejects.toMatchObject({
    code: "storage_failed",
    manifestPath: "/m.json",
  });
});

test("a call the helper never answers times out, and the helper stays usable", async () => {
  const { audio, events } = client(FAKE, ROOT, { resume: 50 });
  const before = await audio.status();
  const began = performance.now();
  await expect(audio.resume()).rejects.toMatchObject({
    message: "resume got no answer in 50 ms",
    code: "timeout",
  });
  expect(performance.now() - began).toBeLessThan(2000);
  // The same process answers, and its late reply to the first call goes nowhere.
  expect(await audio.status()).toEqual(before);
  expect(events).toEqual([{ event: "routeChanged", deviceName: "cancelled 2" }]);
  expect(await failure(audio.resume({ timeoutMs: 20 }))).toBe("timeout");
  await audio.close();
  expect(await failure(audio.status())).toBe("closed");
});

test("a call can be cancelled", async () => {
  const { audio, events } = client();
  const controller = new AbortController();
  const waiting = failure(audio.resume({ signal: controller.signal }));
  // An answered call no longer listens.
  await audio.status({ signal: controller.signal });
  controller.abort();
  expect(await waiting).toBe("cancelled");
  expect(await failure(audio.status({ signal: controller.signal }))).toBe("cancelled");
  await audio.status();
  expect(events).toEqual([{ event: "routeChanged", deviceName: "cancelled 1" }]);
});

test("a crash rejects what's waiting, tells listeners, and the next call starts afresh", async () => {
  const { audio, events } = client();
  const before = await audio.status();
  const waiting = [audio.resume(), audio.pause()].map(failure);
  expect(await Promise.all(waiting)).toEqual(["exited", "exited"]);
  expect(events.filter(({ event }) => event === "exited")).toHaveLength(1);
  expect(await audio.status()).not.toEqual(before);
});

test("a helper that can't start rejects every time", async () => {
  const { audio } = client("/nowhere/calaudio");
  expect(await failure(audio.status())).toBe("exited");
  expect(await failure(audio.status())).toBe("exited");
});

test("an unsubscribed listener hears nothing more", async () => {
  const { audio, events } = client();
  const heard: CalAudioEvent[] = [];
  audio.onEvent((event) => heard.push(event))();
  await audio.start({ outputDir: `${ROOT}/a` });
  expect(events).toHaveLength(4);
  expect(heard).toEqual([]);
});

test("refuses paths outside the recordings directory without starting the helper", async () => {
  const { audio } = client("/nowhere/calaudio");
  for (const path of [
    ROOT,
    "/",
    "/etc",
    `${ROOT}-other/a`,
    `${ROOT}/../etc`,
    `${ROOT}/a/../b`,
    `${ROOT}/a/`,
    "a",
    "",
    `${ROOT}/a\0`,
  ]) {
    expect(await failure(audio.start({ outputDir: path }))).toBe("invalid_path");
    expect(await failure(audio.recover(path))).toBe("invalid_path");
    expect(await failure(audio.transcribeApple({ wavPath: path }))).toBe("invalid_path");
  }
  // A name that merely begins with dots is fine, so this one gets as far as starting.
  expect(await failure(audio.start({ outputDir: `${ROOT}/..a` }))).toBe("exited");
});

test("refuses links inside the recordings directory, and a link in its place", async () => {
  const { audio } = client("/nowhere/calaudio");
  symlinkSync(OUTSIDE, join(ROOT, "link"));
  writeFileSync(join(OUTSIDE, "a.wav"), "");
  symlinkSync(join(OUTSIDE, "a.wav"), join(ROOT, "link.wav"));
  for (const path of ["link", "link/meeting", "link/new", "link/a.wav", "link.wav"]) {
    expect(await failure(audio.start({ outputDir: join(ROOT, path) }))).toBe("invalid_path");
    expect(await failure(audio.recover(join(ROOT, path)))).toBe("invalid_path");
    expect(await failure(audio.transcribeApple({ wavPath: join(ROOT, path) }))).toBe(
      "invalid_path",
    );
  }
  const { audio: linked } = client("/nowhere/calaudio", join(ROOT, "link"));
  expect(await failure(linked.recover(join(ROOT, "link/meeting")))).toBe("invalid_path");
});

test("starting makes the recordings directory; reading doesn't", async () => {
  const root = join(base, "new/recordings");
  const { audio } = client(FAKE, root);
  expect(await failure(audio.recover(join(root, "a")))).toBe("invalid_path");
  expect(existsSync(root)).toBe(false);
  await audio.start({ outputDir: join(root, "a") });
  expect(existsSync(root)).toBe(true);
});

test("closing lets the helper finish, then refuses calls", async () => {
  const { audio, events } = client();
  await audio.status();
  const waiting = failure(audio.resume());
  await Promise.all([audio.close(), audio.close()]);
  expect(await waiting).toBe("exited");
  expect(events).toEqual([
    { event: "stopped", manifestPath: "/r/a/manifest.json", durationMs: 100 },
  ]);
  expect(await failure(audio.status())).toBe("closed");
});

test("closing before the helper was needed starts nothing", async () => {
  await client("/nowhere/calaudio").audio.close();
});

test("closing kills a helper that won't leave", async () => {
  process.env.FAKE_CALAUDIO_HANGS = "1";
  try {
    const { audio } = client();
    await audio.status();
    await audio.close(100);
  } finally {
    delete process.env.FAKE_CALAUDIO_HANGS;
  }
});

// Needs `bun run prepare:dev`; CI's Linux runner has no Swift helper. Nothing here records
// or asks for access.
describe.skipIf(!existsSync(REAL))("the built helper", () => {
  const root = join(base, "real");
  beforeAll(() => mkdirSync(root));

  test("describes the Mac", async () => {
    const { audio } = client(REAL, root);
    const [permissions, inputs, apps, status, speech] = await Promise.all([
      audio.permissions(),
      audio.listInputs(),
      audio.listApps(),
      audio.status(),
      audio.appleSpeechStatus(),
    ]);
    expect(["notDetermined", "authorized", "denied", "restricted"]).toContain(
      permissions.microphone,
    );
    expect(permissions.systemAudioSupported).toBeBoolean();
    expect(permissions.speechAnalyzerSupported).toBe(speech.supported);
    expect(permissions.osVersion).toMatch(/^\d+\.\d+\.\d+$/);
    for (const input of inputs)
      expect(input).toEqual({
        uid: expect.any(String),
        name: expect.any(String),
        isDefault: expect.any(Boolean),
        sampleRate: expect.any(Number),
      });
    expect(inputs.filter((input) => input.isDefault).length).toBeLessThanOrEqual(1);
    for (const app of apps)
      expect(app).toEqual({
        pid: expect.any(Number),
        bundleId: expect.any(String),
        name: expect.any(String),
        isBrowser: expect.any(Boolean),
        audioActive: expect.any(Boolean),
      });
    expect(status).toEqual({ state: "idle", elapsedMs: 0, micMuted: false });
    expect(speech.supportedLocales).toBeArray();
  });

  test("refuses to control a recording that isn't there", async () => {
    const { audio } = client(REAL, root);
    const calls = [audio.pause(), audio.resume(), audio.setMicMuted(true), audio.stop()];
    expect(await Promise.all(calls.map(failure))).toEqual(Array(4).fill("not_recording"));
  });

  const manifest = {
    version: 1,
    state: "recording",
    sampleRate: 16_000,
    startedAt: "2026-12-21T17:00:00Z",
    durationMs: 0,
    tracks: ["mic"],
    pauses: [],
    segments: [],
  };

  test("recovers a recording cut short", async () => {
    const { audio } = client(REAL, root);
    mkdirSync(join(root, "cut"));
    writeFileSync(join(root, "cut/manifest.json"), JSON.stringify(manifest));
    expect(await audio.recover(join(root, "cut"))).toMatchObject({
      ...manifest,
      state: "recovered",
    });
  });

  test("refuses links the client can't see", async () => {
    const { audio } = client(REAL, root);
    const recording = join(root, "linked");
    mkdirSync(recording);
    writeFileSync(join(OUTSIDE, "manifest.json"), JSON.stringify(manifest));
    symlinkSync(join(OUTSIDE, "manifest.json"), join(recording, "manifest.json"));
    expect(await failure(audio.recover(recording))).toBe("invalid_path");
    rmSync(join(recording, "manifest.json"));
    writeFileSync(join(recording, "manifest.json"), JSON.stringify(manifest));
    symlinkSync(join(OUTSIDE, "a.wav"), join(recording, "mic-0001.wav"));
    expect(await failure(audio.recover(recording))).toBe("invalid_path");
  });

  test("checks paths itself", async () => {
    symlinkSync(OUTSIDE, join(root, "link"));
    const lines = [
      ["start", { rootDir: root, outputDir: join(root, "link/new") }],
      ["recover", { rootDir: root, outputDir: join(root, "link/meeting") }],
      ["recover", { outputDir: join(root, "cut") }],
      ["recover", { rootDir: root, outputDir: OUTSIDE }],
    ].map(([method, params], id) => JSON.stringify({ id, method, params }));
    const child = Bun.spawn([REAL], { stdin: "pipe", stdout: "pipe" });
    child.stdin.write(`${lines.join("\n")}\n`);
    child.stdin.end();
    const replies = (await new Response(child.stdout).text()).trim().split("\n");
    expect(replies.map((line) => JSON.parse(line).code)).toEqual(Array(4).fill("invalid_path"));
    expect(readdirSync(OUTSIDE)).not.toContain("new");
  });

  test("closes cleanly", async () => {
    const { audio, events } = client(REAL, root);
    await audio.status();
    await audio.close();
    expect(events).toEqual([]);
  });
});
