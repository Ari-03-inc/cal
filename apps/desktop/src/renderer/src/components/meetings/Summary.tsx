import { meetingNoteStructuredSchema, PROVIDER_NAMES, resolveModelSelection } from "@cal/ai";
import { type ReactNode, useState } from "react";
import type { MeetingDetail, MeetingNotes, NotesState } from "../../../../shared/meetings";
import { type Account, mustSignIn } from "../../lib/account";
import { useAiState } from "../../lib/ai";
import {
  describeError,
  notesActions,
  useNotesState,
  useSyncedSummary,
} from "../../lib/meetingNotes";
import { showToast } from "../../lib/toast";
import { openSettings, toggleOverlay } from "../../lib/ui";
import type { ModelOverride } from "../AskAi";
import { ModelEffort } from "../ModelEffort";
import { ModelPicker } from "../ModelPicker";
import { RowButton } from "../settings/controls";
import { Select } from "../ui";
import { Evidence, Notice, Panel } from "./parts";

// The first panel: the notes a model made from the transcript, and making them (again).
export function Summary({
  meeting,
  account,
  beforeMaking,
}: {
  meeting: MeetingDetail;
  account: Account;
  // Saves what the notes are made from; gives whether it could.
  beforeMaking: () => Promise<boolean>;
}) {
  const state = useNotesState();
  const [picked, setPicked] = useState<string>();
  // The template picked, else that of the latest notes, else the usual one.
  const templateId = picked ?? meeting.notes[0]?.templateId ?? state?.prefs.defaultTemplateId;
  const notes = meeting.notes.find((each) => each.templateId === templateId);
  const templateName = state?.templates.find(({ id }) => id === templateId)?.name;
  const synced = useSyncedSummary(meeting, notes, templateName);
  // The text being approved for the user's other devices, as it was when they were shown it.
  const [approval, setApproval] = useState<Approval>();
  if (notes && approval?.notes.id === notes.id)
    return (
      <Panel title="Sync this summary?">
        <Approve
          approval={approval}
          connected={account.sync.connected}
          onClose={() => setApproval(undefined)}
        />
      </Panel>
    );
  return (
    <Panel
      title="Summary and decisions"
      controls={
        notes &&
        state && (
          <SyncSummary
            {...{ notes, synced, account, prefs: state.prefs }}
            onReview={(markdown) => setApproval({ notes, markdown })}
          />
        )
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pt-1 pb-3">
        {state && templateId !== undefined && meeting.segments.length > 0 && (
          <Making
            {...{ meeting, state, templateId, beforeMaking }}
            made={notes !== undefined}
            onTemplate={setPicked}
          />
        )}
        {notes && notes.transcriptRevision !== meeting.transcriptRevision && (
          <p role="status" className="mb-3 rounded-md bg-hover px-2.5 py-1.5 text-small text-ink-2">
            The transcript has changed since these notes were made. Regenerate them to match it.
          </p>
        )}
        {notes ? (
          <Notes notes={notes} />
        ) : (
          <Notice>
            {meeting.segments.length === 0
              ? "Notes are made from the transcript, once there is one."
              : `No notes${templateName ? ` from the ${templateName} template` : ""} yet.`}
          </Notice>
        )}
      </div>
    </Panel>
  );
}

function Making({
  meeting,
  state,
  templateId,
  made,
  beforeMaking,
  onTemplate,
}: {
  meeting: MeetingDetail;
  state: NotesState;
  templateId: string;
  made: boolean;
  beforeMaking: () => Promise<boolean>;
  onTemplate: (id: string) => void;
}) {
  const { state: ai } = useAiState();
  const [override, setOverride] = useState<ModelOverride>({});
  const [asking, setAsking] = useState(false);
  const { id } = meeting;
  const active = state.active?.meetingId === id ? state.active : undefined;
  const waiting = state.waiting.find(({ meetingId }) => meetingId === id);
  const failed = state.failed.find(({ meetingId }) => meetingId === id);
  const known = state.templates.some((each) => each.id === templateId);
  const templates = [
    ...state.templates.map(({ id: value, name }) => ({ value, label: name })),
    ...(known ? [] : [{ value: templateId, label: "Deleted template" }]),
  ];
  const selection = ai?.enabled ? resolveModelSelection(ai, "smart", override) : undefined;

  const make = async () => {
    setAsking(true);
    // All that is on screen, so another default can't send the transcript to anyone else.
    if (selection && (await beforeMaking()))
      await notesActions.summarize(id, {
        templateId,
        modelRef: {
          connectionId: selection.model.connectionId,
          modelId: selection.model.modelId,
        },
        effort: selection.effort ?? "",
      });
    setAsking(false);
  };

  return (
    <div className="mb-3 flex flex-col gap-2 border-b border-grid pb-3">
      <div className="flex flex-wrap items-start gap-1.5">
        <Select
          value={templateId}
          options={templates}
          onChange={onTemplate}
          label="Template"
          width={150}
        />
        <RowButton onClick={() => openSettings("meetings")}>Edit templates</RowButton>
        {ai?.enabled && (
          <>
            <ModelPicker
              state={ai}
              // The model that will run. The saved one is named only when nothing can run.
              value={override.model ?? selection?.model ?? ai.preferences.defaults.smart?.model}
              onChange={({ connectionId, modelId }) =>
                setOverride({ ...override, model: { connectionId, modelId } })
              }
              label="Model for these notes"
              contained
              maxHeight={300}
            />
            <ModelEffort
              model={selection?.model}
              value={selection?.effort}
              onChange={(effort = "") => setOverride({ ...override, effort })}
              label="Effort for these notes"
              contained
              maxHeight={300}
            />
          </>
        )}
      </div>
      {active || waiting ? (
        <div className="flex items-center gap-2">
          <p role="status" className="min-w-0 flex-1 text-small text-ink-2">
            {active
              ? `Making notes…${active.total > 1 ? ` ${active.completed} of ${active.total} parts done` : ""}`
              : waiting?.error
                ? `${waiting.error} Cal will try again soon.`
                : `Waiting to make notes${waiting?.modelLabel ? ` with ${waiting.modelLabel}` : ""}…`}
          </p>
          <RowButton label="Cancel making notes" onClick={() => void notesActions.cancel(id)}>
            Cancel
          </RowButton>
        </div>
      ) : (
        <>
          {failed && (
            <p role="alert" className="text-small text-danger">
              {failed.error}
            </p>
          )}
          {ai && !ai.enabled ? (
            <div className="flex items-center gap-2">
              <p className="flex-1 text-small text-ink-3">
                Making notes needs AI to be set up and turned on.
              </p>
              <RowButton onClick={() => openSettings("ai")}>Open AI settings</RowButton>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!selection || !known || asking}
                onClick={() => void make()}
                className="h-6 shrink-0 rounded-md bg-accent-solid px-2.5 text-small font-medium text-white disabled:opacity-50"
              >
                {made ? "Regenerate" : "Generate notes"}
              </button>
              <p className="min-w-0 flex-1 text-caption text-ink-3">
                {selection
                  ? `Sends the transcript and your notes to ${PROVIDER_NAMES[selection.model.provider]}.`
                  : "Choose a model first."}
              </p>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function Notes({ notes }: { notes: MeetingNotes }) {
  const { success, data } = meetingNoteStructuredSchema.safeParse(notes.structured);
  if (!success) return <p className="text-body whitespace-pre-wrap text-ink">{notes.markdown}</p>;
  const { overview, sections, decisions, openQuestions } = data;
  return (
    <div className="flex flex-col gap-3 text-body text-ink select-text" data-notes>
      {overview && <p className="whitespace-pre-wrap">{overview}</p>}
      {sections.map(({ heading, bullets }, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: two sections may share a heading.
        <Listed key={index} title={heading} items={bullets} />
      ))}
      <Listed
        title="Decisions"
        items={decisions.map((each) => (
          <>
            {each.summary}
            <Evidence ids={each.evidenceSegmentIds} />
          </>
        ))}
      />
      <Listed
        title="Open questions"
        items={openQuestions.map((each) => (
          <>
            {each.question}
            <Evidence ids={each.evidenceSegmentIds} />
          </>
        ))}
      />
      {notes.modelLabel && (
        <p className="text-caption text-ink-3">
          Made by {notes.modelLabel}. Check anything important against the transcript.
        </p>
      )}
    </div>
  );
}

function Listed({ title, items }: { title: string; items: readonly ReactNode[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h4 className="mb-0.5 text-small font-semibold text-ink-2">{title}</h4>
      <ul className="list-disc space-y-0.5 pl-4">
        {items.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of text.
          <li key={index}>{item}</li>
        ))}
      </ul>
    </div>
  );
}

interface Approval {
  notes: MeetingNotes;
  markdown: string;
}

async function report(change: () => Promise<unknown>, done: string) {
  try {
    await change();
    showToast(done);
    return true;
  } catch (error) {
    showToast(describeError(error));
    return false;
  }
}

// Exactly what would be sent, for the user to read before it is.
function Approve({
  approval: { notes, markdown },
  connected,
  onClose,
}: {
  approval: Approval;
  connected: boolean;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    const { publishSummary } = window.cal.meetings;
    await report(
      () => publishSummary(notes.meetingId, notes.id, notes.transcriptRevision, markdown),
      connected
        ? "Sending the summary to your iPhone and iPad."
        : "Queued. The summary syncs once you're back online.",
    );
    onClose();
  };
  return (
    <>
      <p className="px-3 pt-1 text-small text-ink-2">
        This text goes to Cal's server and your other devices, with the meeting's title and time.
      </p>
      <textarea
        readOnly
        value={markdown}
        aria-label="Summary to sync"
        data-approval
        className="m-3 min-h-0 flex-1 resize-none rounded-md bg-raised p-2.5 text-small text-ink outline-none focus-visible:shadow-[inset_0_0_0_2px_var(--cal-accent)]"
      />
      <div className="flex shrink-0 justify-end gap-2 px-3 pb-3">
        <RowButton autoFocus onClick={onClose}>
          Cancel
        </RowButton>
        <RowButton disabled={busy} onClick={() => void send()}>
          Send summary
        </RowButton>
      </div>
    </>
  );
}

// Syncs this summary to the user's other devices, only once they have read and approved it
// and only with that turned on in Settings and an account to sync with. A copy already there
// can always be removed.
function SyncSummary({
  notes,
  synced: { row, markdown, outdated },
  account,
  prefs,
  onReview,
}: {
  notes: MeetingNotes;
  synced: ReturnType<typeof useSyncedSummary>;
  account: Account;
  prefs: NotesState["prefs"];
  onReview: (markdown: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const signIn = mustSignIn(account);
  const { connected, pending } = account.sync;
  const canSend = prefs.syncSummaries && markdown !== undefined;
  const review = () => markdown !== undefined && onReview(markdown);
  const remove = async () => {
    setBusy(true);
    const { unpublishSummary } = window.cal.meetings;
    await report(
      () => unpublishSummary(notes.meetingId, notes.id),
      notes.syncedElsewhere
        ? "Removed here. Copies in another account go once you sign in to it."
        : signIn
          ? "Removed here. Sign in to remove it from your other devices."
          : connected
            ? "Removed from your other devices."
            : "Removed here, and from your other devices once you're back online.",
    );
    setBusy(false);
  };
  const { syncedElsewhere } = notes;
  return (
    <>
      {signIn
        ? (row || prefs.syncSummaries) && (
            <RowButton onClick={() => toggleOverlay("signIn")}>Sign in to sync</RowButton>
          )
        : (row || syncedElsewhere) && (
            <span className="truncate text-caption text-ink-3" data-synced>
              {/* Changes waiting to upload aren't told apart, so any may be this one. */}
              {!row
                ? "Synced to another account"
                : outdated
                  ? `An older copy is ${pending > 0 ? "queued" : "synced"}`
                  : pending > 0
                    ? "Queued to sync"
                    : "Synced"}
            </span>
          )}
      {!signIn && !row && canSend && (
        <RowButton disabled={busy} onClick={review}>
          Sync summary to iPhone
        </RowButton>
      )}
      {!signIn && outdated && canSend && (
        <RowButton disabled={busy} label="Update the synced summary" onClick={review}>
          Update
        </RowButton>
      )}
      {(row || syncedElsewhere) && (
        <RowButton disabled={busy} label="Remove the synced summary" onClick={() => void remove()}>
          Remove
        </RowButton>
      )}
    </>
  );
}
