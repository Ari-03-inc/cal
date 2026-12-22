import { type ReactNode, useState } from "react";
import type { TranscriptionState } from "../../../../shared/meetings";
import { transcriptionActions } from "../../lib/meetings";
import { RowButton } from "../settings/controls";

interface Retried {
  meetingId: string;
  title: string;
  // Where the user agreed to upload it as they recorded it.
  uploadsTo?: string;
  // False when that isn't known, so the model it was made for can't be offered by name.
  originalKnown?: boolean;
}

/**
 * The buttons that transcribe a recording again: with the chosen model, unless that would
 * upload it to somewhere the user didn't agree to when recording. Then the model it was made
 * for is one press away, and the upload is asked about by name (`question`). Main refuses one
 * that wasn't.
 */
export function useRetry(
  { meetingId, title, uploadsTo, originalKnown = true }: Retried,
  { engines, models, selectedModelId }: TranscriptionState,
): { question?: string; buttons: ReactNode } {
  // The model being asked about, so choosing another one takes the question back.
  const [asked, setAsked] = useState<string>();
  const model = models.find(({ id }) => id === selectedModelId);
  const nameOf = (engineId: string) =>
    engines.find(({ id }) => id === engineId)?.displayName ?? engineId;
  if (!model || model.local || model.engineId === uploadsTo)
    return {
      buttons: (
        <RowButton
          label={`Retry Transcription of ${title}`}
          onClick={() => void transcriptionActions.retry(meetingId, model?.id)}
        >
          Retry Transcription
        </RowButton>
      ),
    };
  const provider = nameOf(model.engineId);
  if (asked === model.id)
    return {
      question: `Upload this ${uploadsTo || !originalKnown ? "" : "local "}recording to ${provider}?`,
      buttons: (
        <>
          <RowButton
            label={`Upload ${title} to ${provider}`}
            onClick={(event) => {
              // The second half of a double click on the button before isn't an answer.
              if (event.detail > 1) return;
              setAsked(undefined);
              void transcriptionActions.retry(meetingId, model.id, { confirmCloudUpload: true });
            }}
          >
            Upload to {provider}
          </RowButton>
          <RowButton
            autoFocus
            label={`Cancel, don't upload ${title}`}
            onClick={() => setAsked(undefined)}
          >
            Cancel
          </RowButton>
        </>
      ),
    };
  const original = uploadsTo ? `Retry with ${nameOf(uploadsTo)}` : "Retry on This Mac";
  return {
    buttons: (
      <>
        {originalKnown && (
          <RowButton
            label={`${original}: ${title}`}
            onClick={() => void transcriptionActions.retry(meetingId)}
          >
            {original}
          </RowButton>
        )}
        <RowButton label={`Retry with ${provider}…: ${title}`} onClick={() => setAsked(model.id)}>
          Retry with {provider}…
        </RowButton>
      </>
    ),
  };
}
