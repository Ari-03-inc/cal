import { readFile } from "node:fs/promises";
import type {
  EngineAvailability,
  FetchLike,
  TranscriptChunk,
  TranscriptionCall,
  TranscriptionEngine,
  TranscriptionEngineInfo,
} from "@cal/ai";
import { isObject } from "../../ai/input";
import { TranscriptionError } from "../errors";
import {
  cancelled,
  chunk,
  languageOf,
  linesOf,
  linesOrWhole,
  list,
  parseJson,
  unreadable,
  whole,
} from "./chunks";

/*
 * The services a file can be uploaded to, with the user's own key. Each is an engine of its
 * own, since agreeing to an upload is agreeing to one of them.
 */

const UPLOAD_TIMEOUT_MS = 2 * 60_000;

export interface CloudOptions {
  // The user's key for a service. Throws when there is none, saying what to do about it. Read
  // for each file, so a key that is removed stops the uploads.
  apiKey(service: TranscriptionEngineInfo): string;
  keyAvailability(service: TranscriptionEngineInfo): EngineAvailability;
  fetch?: FetchLike;
}

interface Request {
  url: string;
  headers: Record<string, string>;
  body: BodyInit;
}

interface Service
  extends Required<Pick<TranscriptionEngineInfo, "id" | "displayName" | "keyFrom">> {
  // `name` is the model's name to the service.
  request(call: TranscriptionCall, name: string, key: string, audio: Blob): Request;
  read(answer: Record<string, unknown>, call: TranscriptionCall, name: string): TranscriptChunk[];
}

function form(fields: Record<string, string | Blob | undefined>) {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields))
    if (typeof value === "string") body.append(name, value);
    else if (value) body.append(name, value, value.type === "audio/wav" ? "audio.wav" : name);
  return body;
}

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
const languageIn = ({ locale }: TranscriptionCall) => (locale ? languageOf(locale) : undefined);

// Whisper's segments, with times in seconds.
const segmentsOf = ({ segments, text }: Record<string, unknown>, call: TranscriptionCall) =>
  linesOrWhole(
    call,
    list(segments ?? []).map(({ start, end, text }) => chunk(call, { start, end, text }, 1000)),
    text,
  );

const openAi: Service = {
  id: "openai_audio",
  displayName: "OpenAI",
  keyFrom: "openai",
  request(call, name, key, file) {
    const language = languageIn(call);
    // Only whisper-1 gives times; the API refuses to for the GPT models.
    const timed = name === "whisper-1";
    return {
      url: "https://api.openai.com/v1/audio/transcriptions",
      headers: bearer(key),
      body: form({
        file,
        model: name,
        response_format: timed ? "verbose_json" : "json",
        "timestamp_granularities[]": timed ? "segment" : undefined,
        // gpt-transcribe takes a list of languages, and refuses the field the others take.
        [name === "gpt-transcribe" ? "languages[]" : "language"]: language,
      }),
    };
  },
  read: (answer, call, name) =>
    name === "whisper-1" ? segmentsOf(answer, call) : [whole(call, answer.text)],
};

const deepgram: Service = {
  id: "deepgram",
  displayName: "Deepgram",
  keyFrom: "own",
  request(call, name, key, body) {
    const url = new URL("https://api.deepgram.com/v1/listen");
    url.searchParams.set("model", name);
    url.searchParams.set("smart_format", "true");
    url.searchParams.set("utterances", "true");
    // Keeps recordings out of the training of Deepgram's models.
    url.searchParams.set("mip_opt_out", "true");
    const language = languageIn(call);
    if (language) url.searchParams.set("language", language);
    return {
      url: url.href,
      headers: { Authorization: `Token ${key}`, "Content-Type": "audio/wav" },
      body,
    };
  },
  read({ results }, call) {
    if (!isObject(results)) throw unreadable();
    const lines = list(results.utterances ?? []).map(({ start, end, transcript, confidence }) =>
      chunk(call, { start, end, text: transcript, confidence }, 1000),
    );
    if (lines.some(({ text }) => text.trim())) return lines;
    // Without utterances there is only each channel's whole text.
    return list(results.channels).flatMap(({ alternatives }) =>
      list(alternatives)
        .slice(0, 1)
        .map(({ transcript, confidence }) =>
          chunk(call, { start: 0, end: call.durationMs, text: transcript, confidence }),
        ),
    );
  },
};

const xai: Service = {
  id: "xai",
  displayName: "xAI Grok",
  keyFrom: "xai",
  request(call, name, key, file) {
    const language = languageIn(call);
    return {
      url: "https://api.grok.com/v1/stt",
      headers: bearer(key),
      // It may ignore what comes after the file. Numbers are written out as such only for a
      // language it is told.
      body: form({ model: name, language, format: language && "true", file }),
    };
  },
  read: (answer, call) => linesOf(call, answer, 1000),
};

const groq: Service = {
  id: "groq",
  displayName: "Groq",
  keyFrom: "own",
  request: (call, name, key, file) => ({
    url: "https://api.groq.com/openai/v1/audio/transcriptions",
    headers: bearer(key),
    body: form({
      file,
      model: name,
      response_format: "verbose_json",
      "timestamp_granularities[]": "segment",
      language: languageIn(call),
    }),
  }),
  read: segmentsOf,
};

const elevenLabs: Service = {
  id: "elevenlabs",
  displayName: "ElevenLabs",
  keyFrom: "own",
  request: (call, name, key, file) => ({
    url: "https://api.elevenlabs.io/v1/speech-to-text",
    headers: { "xi-api-key": key },
    body: form({
      model_id: name,
      language_code: languageIn(call),
      timestamps_granularity: "word",
      // Otherwise "(laughter)" is part of what was said.
      tag_audio_events: "false",
      file,
    }),
  }),
  read: (answer, call) => linesOf(call, answer, 1000),
};

// It refuses a file over any other.
const ASSEMBLYAI_LANGUAGES = new Set(
  "en es de fr it pt tr nl sv no da fi hi vi ar he ja ur zh ko ca gl ru ro et fa yue af mr zu xh nn".split(
    " ",
  ),
);
const assemblyAi: Service = {
  id: "assemblyai",
  displayName: "AssemblyAI",
  keyFrom: "own",
  request(call, name, key, audio) {
    const language = languageIn(call);
    const config = {
      timestamps: true,
      ...(language && ASSEMBLYAI_LANGUAGES.has(language) && { language_codes: [language] }),
    };
    return {
      url: "https://sync.assemblyai.com/v1/transcribe",
      headers: { Authorization: key, "X-AAI-Model": name },
      body: form({
        config: new Blob([JSON.stringify(config)], { type: "application/json" }),
        audio,
      }),
    };
  },
  read: (answer, call) => linesOf(call, answer, 1),
};

export function createCloudEngines({
  apiKey,
  keyAvailability,
  fetch = (url, init) => globalThis.fetch(url, init),
}: CloudOptions): TranscriptionEngine[] {
  // Uploads to a service and returns its JSON. `fetch` never follows a redirect, which could
  // take the key and the audio somewhere else.
  async function upload(service: string, { url, ...init }: Request, signal?: AbortSignal) {
    const limit = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        ...init,
        method: "POST",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, limit]) : limit,
      });
      const { status } = response;
      if (!response.ok) {
        await response.body?.cancel();
        if (status === 401 || status === 403)
          throw new TranscriptionError("auth_invalid", `${service} didn't accept your API key.`);
        const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
        const retryAfterMs = seconds >= 0 ? seconds * 1000 : undefined;
        if (status === 429)
          throw new TranscriptionError(
            "rate_limited",
            `${service} is getting too many requests, or your account is out of credit.`,
            true,
            retryAfterMs,
          );
        throw new TranscriptionError(
          "provider_error",
          `${service} couldn't transcribe this recording.`,
          status === 408 || status >= 500,
          retryAfterMs,
        );
      }
      return parseJson(await response.text());
    } catch (error) {
      if (signal?.aborted) throw cancelled();
      if (error instanceof TranscriptionError) throw error;
      throw new TranscriptionError("network", `Cal couldn't reach ${service}.`, true);
    }
  }

  // The order Settings offers them in.
  return [openAi, deepgram, xai, groq, elevenLabs, assemblyAi].map(
    ({ id, displayName, keyFrom, request, read }) => {
      const info = { id, displayName, local: false, keyFrom };
      return {
        ...info,
        availability: async () => keyAvailability(info),
        async transcribe(call) {
          const { model, wavPath, signal } = call;
          if (signal?.aborted) throw cancelled();
          const name = model.id.slice(model.id.indexOf(":") + 1);
          const audio = new Blob([await readFile(wavPath)], { type: "audio/wav" });
          const answer = await upload(
            displayName,
            request(call, name, apiKey(info), audio),
            signal,
          );
          if (!isObject(answer)) throw unreadable();
          return read(answer, call, name);
        },
      };
    },
  );
}
