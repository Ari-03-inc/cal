import type { MeetingsErrorInfo } from "../../shared/meetings";
import { CalAudioError } from "../calaudio";

// A failure whose message is written for the user.
export class MeetingsError extends Error {
  override name = "MeetingsError";
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// A transcription that failed. A `transient` one is worth another try as it is.
export class TranscriptionError extends MeetingsError {
  constructor(
    code: string,
    message: string,
    readonly transient = false,
    // How long the service asked to be left alone, when it said.
    readonly retryAfterMs?: number,
  ) {
    super(code, message);
  }
}

// What calaudio's failures mean to the user, by its code.
const MESSAGES: Record<string, string> = {
  microphone_not_determined: "Cal needs microphone access to record.",
  microphone_denied: "Microphone access is off for Cal. Turn it on in System Settings.",
  unsupported_os: "Recording other apps needs macOS 14.2 or later.",
  app_not_found: "That app isn't running anymore. Choose another audio source.",
  app_ambiguous: "More than one copy of that app is running. Quit one, or choose All Mac audio.",
  system_audio_failed: "Cal couldn't listen to that app's audio. Try All Mac audio.",
  storage_failed: "Cal couldn't save the recording. Check that your disk has space.",
  timeout: "Cal's audio recorder didn't answer. Try again.",
  exited: "Cal's audio recorder stopped. Try again.",
  closed: "Cal is quitting.",
  not_recording: "Nothing is being recorded.",
  already_recording: "Something is already being recorded.",
};

export const codeOf = (error: unknown) =>
  error instanceof CalAudioError || error instanceof MeetingsError ? error.code : "failed";

// What goes to a window: never an internal message, which could name files.
export function toMeetingsError(error: unknown): MeetingsErrorInfo {
  const code = codeOf(error);
  if (error instanceof MeetingsError) return { code, message: error.message };
  return { code, message: MESSAGES[code] ?? "Something went wrong with the recording. Try again." };
}
