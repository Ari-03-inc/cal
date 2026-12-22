import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lookup as resolveHost } from "node:dns/promises";
import {
  accessSync,
  chmodSync,
  constants,
  createReadStream,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  type CustomModelInput,
  customModelInputSchema,
  type FetchLike,
  type TranscriptionEngineRegistry,
  type TranscriptionModelDescriptor,
} from "@cal/ai";
import { readJsonFile, writeJsonFile } from "../../ai/files";
import { isObject } from "../../ai/input";
import { MeetingsError } from "../errors";

/*
 * The speech models on this Mac: the weights Cal downloads into a directory of its own, and
 * the models of their own that users point it to. Both stay on this Mac.
 */

// For a model whose size isn't known.
const MAX_BYTES = 8_000_000_000;
const MAX_REDIRECTS = 5;
// A download that sends nothing for this long has stalled.
const STALLED_MS = 60_000;

const CUSTOM_ID = /^custom:[0-9a-f-]{36}$/;

export interface DownloadProgress {
  bytesReceived: number;
  totalBytes: number;
}

// What only main may know about a custom model.
interface CustomModel extends CustomModelInput {
  id: string;
}

export type ModelManager = ReturnType<typeof createModelManager>;

export interface ModelManagerOptions {
  dataDir: string;
  // With its engines already in it, to say what a custom model needs.
  registry: TranscriptionEngineRegistry;
  fetch?: FetchLike;
  // The hosts to download from.
  allowHost?: (hostname: string) => boolean;
  // Every address a host name stands for.
  lookup?: (hostname: string) => Promise<readonly { address: string }[]>;
  // A download started, moved along or ended.
  onProgress?: () => void;
  exclude?: (dir: string) => void;
}

interface Download {
  progress: DownloadProgress;
  abort: AbortController;
  // Whether to delete what came so far once it has stopped.
  discard: boolean;
  done: Promise<void>;
}

const cancelled = () => new MeetingsError("cancelled", "The download was cancelled.");
const paused = () => new MeetingsError("paused", "The download was paused.");
const failed = () =>
  new MeetingsError(
    "download_failed",
    "The download didn't finish. Check your connection and try again.",
  );
const unresumable = () =>
  new MeetingsError(
    "invalid_range",
    "The download couldn't carry on from where it was, so it has to start over. Try again.",
  );
const mismatched = () =>
  new MeetingsError(
    "checksum_mismatch",
    "The downloaded file isn't the one Cal expected, so it was deleted. Try again later.",
  );

// Addresses that aren't on the public internet: this Mac, its network, and reserved ranges.
const PRIVATE_V4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const)
  PRIVATE_V4.addSubnet(net, prefix, "ipv4");
// Public IPv6 is all in 2000::/3. The first three are everything else, IPv4-mapped addresses
// included; the rest are the special ranges within it, some of which wrap an IPv4 address.
const PRIVATE_V6 = new BlockList();
for (const [net, prefix] of [
  ["::", 3],
  ["4000::", 2],
  ["8000::", 1],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  PRIVATE_V6.addSubnet(net, prefix, "ipv6");
const LOCAL_NAME = /(^|\.)(localhost|local|internal)$/;

// The name or address in a URL's host, which has already been lowercased, and any IPv4 address
// in it turned into its usual spelling.
const hostOf = ({ hostname }: URL) => hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");

// Whether a host, or an address it stands for, is something other than a public server.
function isPrivateHost(host: string) {
  const kind = isIP(host);
  if (kind === 4) return PRIVATE_V4.check(host, "ipv4");
  if (kind === 6) return PRIVATE_V6.check(host, "ipv6");
  return LOCAL_NAME.test(host);
}

// Where Cal's own models are: Hugging Face, and the servers it sends downloads on to.
const isModelHost = (host: string) =>
  host === "huggingface.co" || host.endsWith(".huggingface.co") || host.endsWith(".hf.co");

const insecure = () =>
  new MeetingsError(
    "insecure_url",
    "Cal downloads models only over HTTPS, from the public servers it knows.",
  );

// The address to download from, checked to be HTTPS on a public server's usual port.
function httpsUrl(address: string, base?: string) {
  let url: URL;
  try {
    url = new URL(address, base);
  } catch {
    throw failed();
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    // "" for 443, which is the default.
    url.port !== "" ||
    isPrivateHost(hostOf(url))
  )
    throw insecure();
  return url;
}

// The part of a file a server says it is sending: "bytes 100-199/200".
function contentRange(response: Response) {
  const found = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
  if (!found) return undefined;
  const [start = 0, end = 0, total = 0] = found.slice(1).map(Number);
  return { start, end, total };
}

// The failures after which what came so far is no use, or in the way.
const USELESS = new Set(["checksum_mismatch", "invalid_range", "disk_full"]);

// Downloads under way or paused, and what older versions left. Nothing else is Cal's to clear.
const TEMPORARY = /^cal-stt-[\w.-]+\.(part|tmp)$/;

async function hashFile(path: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path, { signal })) hash.update(bytes);
  return hash.digest("hex");
}

// Asks Time Machine to leave `dir` out: it can all be downloaded again. Best effort.
const excludeFromBackup = (dir: string) =>
  void execFile(
    "/usr/bin/xattr",
    ["-w", "com.apple.metadata:com_apple_backup_excludeItem", "com.apple.backupd", dir],
    () => undefined,
  );

export function createModelManager({
  dataDir,
  registry,
  fetch = (url, init) => globalThis.fetch(url, init),
  allowHost = isModelHost,
  lookup = (hostname) => resolveHost(hostname, { all: true }),
  onProgress = () => undefined,
  exclude = excludeFromBackup,
}: ModelManagerOptions) {
  const modelsDir = resolve(dataDir, "models", "stt");
  const customFile = join(dataDir, "stt-custom.json");
  const downloads = new Map<string, Download>();

  // Every directory of Cal's on the way to the models. A link at any of them would lead all of
  // this somewhere else.
  const ownDirs = [dirname(modelsDir), modelsDir];
  const isPlainDir = (dir: string) =>
    lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
  // Creates the directory if need be, and refuses one reached through a link.
  const openModelsDir = () => {
    mkdirSync(dataDir, { recursive: true });
    for (const dir of ownDirs) {
      if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
      if (!isPlainDir(dir))
        throw new MeetingsError("invalid_path", "Cal's models folder isn't a plain folder.");
      chmodSync(dir, 0o700);
    }
  };
  // A file of a model's, if it is a plain one that is really there.
  const plainFile = (path: string) => {
    if (!ownDirs.every(isPlainDir)) return undefined;
    const found = lstatSync(path, { throwIfNoEntry: false });
    return found?.isFile() ? found : undefined;
  };

  // Where a model's download goes until it is whole and checked. The name is always the same,
  // so a paused one can be carried on with, even after Cal has been quit.
  const partPath = ({ id }: TranscriptionModelDescriptor) =>
    join(modelsDir, `cal-stt-${id.replace(/[^\w.-]+/g, "_")}.part`);
  // How much of it is here, when that is something to carry on from.
  const partSize = (model: TranscriptionModelDescriptor) => {
    if (!model.download || !model.sizeBytes) return 0;
    const size = plainFile(partPath(model))?.size ?? 0;
    return size <= model.sizeBytes ? size : 0;
  };
  const discardPart = (model: TranscriptionModelDescriptor) => {
    if (ownDirs.every(isPlainDir)) rmSync(partPath(model), { force: true });
  };

  try {
    openModelsDir();
    exclude(modelsDir);
    // Temporary files that no model here can carry on from.
    const parts = new Set(
      registry
        .listModels()
        .filter((model) => partSize(model) > 0)
        .map((model) => basename(partPath(model))),
    );
    for (const name of readdirSync(modelsDir))
      if (TEMPORARY.test(name) && !parts.has(name)) rmSync(join(modelsDir, name), { force: true });
  } catch (error) {
    // Only downloads need it, and they say so.
    console.error("The models folder:", error);
  }

  const modelFor = (id: string) => {
    const model = registry.getModel(id);
    if (!model) throw new MeetingsError("not_found", "That model is no longer here.");
    return model;
  };
  // Where a downloaded model's weights go: a plain name directly inside `modelsDir`.
  const downloadPath = ({ download }: TranscriptionModelDescriptor) => {
    const name = download?.filename ?? "";
    const path = join(modelsDir, name);
    if (!/^\w[\w.-]*$/.test(name) || basename(path) !== name || dirname(path) !== modelsDir)
      throw new MeetingsError("invalid_path", "This model has no file for Cal to manage.");
    return path;
  };

  const custom = new Map<string, CustomModel>();
  const describe = ({ id, runnerPath, weightsPath: _w, ...rest }: CustomModel) =>
    ({
      ...rest,
      id,
      family: "custom",
      supportsStreaming: false,
      local: true,
      custom: true,
      ...(runnerPath !== undefined && { customRunner: true }),
    }) satisfies TranscriptionModelDescriptor;
  // What keeps a custom model from running on its engine, in words for the user.
  const problemWith = ({ engineId, weightsPath, runnerPath }: CustomModelInput) => {
    const spec = registry.customSpec(engineId);
    if (!spec) return "Choose an engine that runs on this Mac.";
    if (spec.weightsRequired && weightsPath === undefined) return "Choose the model's weights.";
    if (spec.runnerRequired && runnerPath === undefined)
      return "Choose the program that runs this model.";
    return undefined;
  };
  const saveCustom = () => writeJsonFile(customFile, { version: 1, models: [...custom.values()] });

  // The ones saved earlier. Their files may be on a disk that isn't here now, so they are
  // checked when used.
  const saved = readJsonFile(customFile);
  for (const each of isObject(saved) && Array.isArray(saved.models) ? saved.models : []) {
    if (!isObject(each)) continue;
    const { id, ...input } = each;
    const parsed = customModelInputSchema.safeParse(input);
    if (typeof id !== "string" || !CUSTOM_ID.test(id) || registry.getModel(id)) continue;
    if (!parsed.success || problemWith(parsed.data)) continue;
    const model = { id, ...parsed.data };
    custom.set(id, model);
    registry.registerModel(describe(model));
  }

  const usable = (path: string, access: number) => {
    if (!isAbsolute(path) || resolve(path) !== path) return false;
    try {
      accessSync(path, access);
      // Homebrew's programs are links to the real ones, so links are followed.
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };

  // Refuses a server Cal doesn't know, or whose name leads to this Mac or its network. What
  // the name leads to can change before the connection is made, which is why this isn't the
  // only guard: the server must also prove its name over TLS, and the file match its checksum.
  async function checkHost(url: URL) {
    const host = hostOf(url);
    if (!allowHost(host)) throw insecure();
    const addresses = await lookup(host);
    if (addresses.length === 0) throw failed();
    if (addresses.some(({ address }) => !isIP(address) || isPrivateHost(address))) throw insecure();
  }

  async function follow(address: string, headers: Record<string, string>, signal: AbortSignal) {
    let url = httpsUrl(address);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await checkHost(url);
      signal.throwIfAborted();
      // By hand, so that every hop is checked too.
      const response = await fetch(url.href, { redirect: "manual", headers, signal });
      const next = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !next) return response;
      await response.body?.cancel();
      url = httpsUrl(next, url.href);
    }
    throw failed();
  }

  // Downloads what is still missing of `model` into `part`, after the `have` bytes there.
  async function fetchRest(
    part: string,
    have: number,
    model: TranscriptionModelDescriptor,
    url: string,
    { abort, progress }: Download,
  ) {
    const { signal } = abort;
    const limit = model.sizeBytes || MAX_BYTES;
    let timer: NodeJS.Timeout | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => abort.abort(failed()), STALLED_MS);
    };
    // Settles the wait even for a source that ignores the signal.
    const stopped = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    stopped.catch(() => undefined);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let file: FileHandle | undefined;
    try {
      alive();
      const headers: Record<string, string> = have > 0 ? { Range: `bytes=${have}-` } : {};
      const response = await Promise.race([follow(url, headers, signal), stopped]);
      const { status, body } = response;
      const partial = status === 206;
      const range = partial ? contentRange(response) : undefined;
      if (partial || status === 416) {
        const fits =
          range !== undefined &&
          have > 0 &&
          range.start === have &&
          range.end >= have &&
          range.end < range.total &&
          range.total === model.sizeBytes;
        if (!fits) {
          await body?.cancel();
          throw unresumable();
        }
      }
      if (!response.ok || !body) throw failed();
      // A server that sends the whole file again starts it over.
      const start = partial ? have : 0;
      const announced = Number(response.headers.get("content-length"));
      const size = start + announced;
      if (announced > 0 && size > limit) throw mismatched();
      // Something else in its place, like a sign-in page of the network's: said before it can
      // write over what is here. A compressed answer's length says nothing.
      const whole = !partial && announced > 0 && !response.headers.has("content-encoding");
      if (whole && model.sizeBytes && size !== model.sizeBytes) throw failed();
      if (!model.sizeBytes && announced > 0) progress.totalBytes = size;
      reader = body.getReader();
      if (!partial) rmSync(part, { force: true });
      // Either the plain file `have` was measured from, or a new one: never through a link.
      file = await open(
        part,
        constants.O_WRONLY |
          constants.O_NOFOLLOW |
          (partial ? constants.O_APPEND : constants.O_CREAT | constants.O_EXCL),
        0o600,
      );
      progress.bytesReceived = start;
      let received = 0;
      while (true) {
        const { done, value } = await Promise.race([reader.read(), stopped]);
        if (done) break;
        alive();
        received += value.byteLength;
        progress.bytesReceived += value.byteLength;
        if (progress.bytesReceived > limit) throw mismatched();
        await file.writeFile(value);
        onProgress();
      }
      await file.sync();
      if (partial && range && received !== range.end - range.start + 1) throw failed();
      // Cut off early. What came can be carried on from.
      if (model.sizeBytes && progress.bytesReceived < model.sizeBytes) throw failed();
    } finally {
      clearTimeout(timer);
      reader?.cancel().catch(() => undefined);
      await file?.close();
    }
  }

  async function download(model: TranscriptionModelDescriptor, running: Download) {
    const { download: source } = model;
    if (!source) throw new MeetingsError("not_downloadable", "This model has nothing to download.");
    const path = downloadPath(model);
    httpsUrl(source.url);
    openModelsDir();
    const part = partPath(model);
    const { signal } = running.abort;
    try {
      const have = partSize(model);
      running.progress.bytesReceived = have;
      // All of it is here when it was stopped while being checked.
      if (have === 0 || have !== model.sizeBytes)
        await fetchRest(part, have, model, source.url, running);
      signal.throwIfAborted();
      // Of the whole file as it is on disk, whichever downloads its parts came from.
      if ((await hashFile(part, signal)) !== source.sha256.toLowerCase()) throw mismatched();
      signal.throwIfAborted();
      renameSync(part, path);
    } catch (error) {
      const reason: unknown = signal.aborted ? signal.reason : error;
      const full = reason instanceof Error && "code" in reason && reason.code === "ENOSPC";
      const problem =
        reason instanceof MeetingsError
          ? reason
          : full
            ? new MeetingsError("disk_full", "There isn't enough disk space for this model.")
            : failed();
      // What came before a pause or a lost connection is worth keeping.
      if (running.discard || USELESS.has(problem.code) || partSize(model) === 0) discardPart(model);
      throw problem;
    }
  }

  // A download under way, or what is here of one that was paused.
  const progressOf = (id: string): (DownloadProgress & { paused: boolean }) | undefined => {
    const running = downloads.get(id);
    if (running) return { ...running.progress, paused: false };
    const model = registry.getModel(id);
    const bytesReceived = model ? partSize(model) : 0;
    return bytesReceived > 0
      ? { bytesReceived, totalBytes: model?.sizeBytes ?? 0, paused: true }
      : undefined;
  };
  const pauseDownload = (id: string) => downloads.get(id)?.abort.abort(paused());
  const cancelDownload = (id: string) => {
    const running = downloads.get(id);
    if (running) {
      // Even if it is already on its way to being paused.
      running.discard = true;
      running.abort.abort(cancelled());
      return;
    }
    const model = registry.getModel(id);
    if (model?.download) discardPart(model);
  };

  function startDownload(id: string): Promise<void> {
    const running = downloads.get(id);
    // One that has been told to stop is waited for, then carried on from.
    if (running?.abort.signal.aborted)
      return running.done.catch(() => undefined).then(() => startDownload(id));
    if (running) return running.done;
    let model: TranscriptionModelDescriptor;
    try {
      model = modelFor(id);
    } catch (error) {
      return Promise.reject(error);
    }
    const started: Download = {
      progress: { bytesReceived: 0, totalBytes: model.sizeBytes ?? 0 },
      abort: new AbortController(),
      discard: false,
      done: Promise.resolve(),
    };
    started.done = download(model, started).finally(() => {
      downloads.delete(id);
      onProgress();
    });
    downloads.set(id, started);
    onProgress();
    return started.done;
  }

  return {
    modelsDir,

    /**
     * Whether nothing is missing on this Mac to run `model`. For one with weights to
     * download that is the whole file: its checksum was checked before it got its name.
     */
    installed(model: TranscriptionModelDescriptor) {
      if (model.custom) return custom.has(model.id);
      if (!model.download) return true;
      const found = plainFile(downloadPath(model));
      return found !== undefined && (!model.sizeBytes || found.size === model.sizeBytes);
    },

    // A model's weights and the program of its own that runs them, checked to be there.
    // Undefined when they aren't.
    files(
      model: TranscriptionModelDescriptor,
    ): { weightsPath: string | undefined; runnerPath: string | undefined } | undefined {
      if (!model.custom) {
        const weightsPath = downloadPath(model);
        return plainFile(weightsPath) ? { weightsPath, runnerPath: undefined } : undefined;
      }
      const found = custom.get(model.id);
      if (!found) return undefined;
      const { weightsPath, runnerPath } = found;
      if (weightsPath !== undefined && !usable(weightsPath, constants.R_OK)) return undefined;
      if (runnerPath !== undefined && !usable(runnerPath, constants.X_OK)) return undefined;
      return { weightsPath, runnerPath };
    },

    progress: progressOf,

    // Resolves once the model is in place. Asking again while it downloads waits for that one.
    downloadModel: startDownload,
    // Stops a download; asking for it again carries on from there.
    pauseDownload,
    // Stops a download, or gives up a paused one, leaving nothing of it.
    cancelDownload,

    // Deletes a downloaded model's weights: that one file, and only if it is a plain file.
    deleteModel(id: string) {
      const model = modelFor(id);
      const path = downloadPath(model);
      cancelDownload(id);
      const found = lstatSync(path, { throwIfNoEntry: false });
      if (!found) return;
      if (!plainFile(path))
        throw new MeetingsError("invalid_path", "Cal couldn't safely delete this model.");
      unlinkSync(path);
    },

    // Adds a model of the user's own to the registry, for good. Returns its id.
    registerCustomModel(input: CustomModelInput): string {
      const parsed = customModelInputSchema.safeParse(input);
      if (!parsed.success)
        throw new MeetingsError(
          "invalid_input",
          parsed.error.issues[0]?.message ?? "Check the model's details.",
        );
      const { data } = parsed;
      const problem = problemWith(data);
      if (problem) throw new MeetingsError("invalid_input", problem);
      if (data.weightsPath !== undefined && !usable(data.weightsPath, constants.R_OK))
        throw new MeetingsError("invalid_path", "There is no file at the model weights path.");
      if (data.runnerPath !== undefined && !usable(data.runnerPath, constants.X_OK))
        throw new MeetingsError("invalid_path", "There is no program at the engine path.");
      const model = { id: `custom:${randomUUID()}`, ...data };
      custom.set(model.id, model);
      try {
        saveCustom();
      } catch (error) {
        custom.delete(model.id);
        throw error;
      }
      registry.registerModel(describe(model));
      return model.id;
    },

    // Forgets a custom model. Its files are the user's, and stay.
    removeCustomModel(id: string) {
      const model = custom.get(id);
      if (!model) throw new MeetingsError("not_found", "That model is no longer here.");
      custom.delete(id);
      try {
        saveCustom();
      } catch (error) {
        custom.set(id, model);
        throw error;
      }
      registry.unregisterModel(id);
    },

    dispose() {
      // To carry on from at the next launch.
      for (const id of downloads.keys()) pauseDownload(id);
    },
  };
}
