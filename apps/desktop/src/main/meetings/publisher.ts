import { randomUUID } from "node:crypto";
import { meetingNoteStructuredSchema } from "@cal/ai";
import { meetingNoteRow, syncedSummaryMarkdown } from "@cal/app-core";
import type { LocalStore } from "@cal/sync";
import type { MeetingsBridge, NotesState } from "../../shared/meetings";
import { MeetingsError } from "./errors";
import type { MeetingStore } from "./store";

/*
 * Sends summaries to the user's other devices, and takes them back. The only way anything
 * gets from meetings.sqlite into the synced store: windows can't write `meeting_notes`
 * themselves (main/data.ts), so what is checked here can't be gone around.
 */

export type PublisherCalls = Pick<
  MeetingsBridge,
  "publishSummary" | "unpublishSummary" | "removeAllSyncedSummaries"
>;

const TABLE = "meeting_notes";

export function createPublisher({
  store,
  synced,
  account,
  notes: notesState,
  onStored,
}: {
  store: MeetingStore;
  // The synced records of `synced.user`, who may have signed out since.
  synced: LocalStore;
  // Who is signed in, with a session that works.
  account(): string | undefined;
  notes(): Pick<NotesState, "prefs" | "templates">;
  // Which notes have a copy has changed.
  onStored(): void;
}) {
  /*
   * Deletes the copies marked for it that are the current user's. Those of other accounts
   * wait until theirs is the active one again.
   */
  const flush = () => {
    const { user } = synced;
    if (user === undefined) return;
    for (const { uuid, accountId, status } of store.listPublications(user)) {
      // One from before accounts were kept is this user's if it is among their records.
      if (accountId === undefined && !synced.get(TABLE, uuid)) continue;
      if (status === "published") {
        if (accountId === undefined) store.claimPublication(uuid, user);
        continue;
      }
      synced.removeUnseen(TABLE, uuid);
      store.forgetPublication(uuid);
    }
  };
  const quietly = () => {
    try {
      flush();
    } catch (error) {
      // They stay marked, for the next time.
      console.error("Removing synced summaries:", error);
    }
  };

  // The store tells of another user before it starts to upload what they had waiting, so a
  // summary deleted meanwhile is gone by then.
  let shownTo = synced.user;
  synced.subscribe(({ local }) => {
    if (local) return;
    quietly();
    if (synced.user === shownTo) return;
    shownTo = synced.user;
    onStored();
  });

  const notesOf = (meetingId: string, noteId: string, accountId?: string) => {
    const found = store.listNotes(meetingId, accountId).find(({ id }) => id === noteId);
    if (!found) throw new MeetingsError("not_found", "Those notes are no longer here.");
    return found;
  };

  const calls: PublisherCalls = {
    async publishSummary(meetingId, noteId, expectedTranscriptRevision, approvedMarkdown) {
      const { prefs, templates } = notesState();
      if (!prefs.syncSummaries)
        throw new MeetingsError("sync_off", "Syncing summaries is off in Settings > Meetings.");
      const user = account();
      if (user === undefined || user !== synced.user)
        throw new MeetingsError("signed_out", "Sign in to sync summaries.");
      const meeting = store.getMeeting(meetingId);
      const notes = notesOf(meetingId, noteId, user);
      if (!meeting) throw new MeetingsError("not_found", "That meeting is no longer here.");
      const structured = meetingNoteStructuredSchema.safeParse(notes.structured);
      if (!structured.success)
        throw new MeetingsError("not_syncable", "Make these notes again before syncing them.");
      const { title } = meeting;
      const templateName = templates.find(({ id }) => id === notes.templateId)?.name;
      const markdown = syncedSummaryMarkdown(structured.data, store.listSegments(meetingId), {
        title,
        ...(templateName && { templateName }),
      });
      const row = meetingNoteRow({
        title,
        startedAt: meeting.startedAt,
        eventExternalId: meeting.eventExternalId,
        eventOccurrenceDate: meeting.eventOccurrenceDate,
        templateName,
        markdown,
      });
      // Compare approval against the final row text that will actually be written.
      if (
        notes.transcriptRevision !== expectedTranscriptRevision ||
        row.markdown !== approvedMarkdown
      )
        throw new MeetingsError(
          "changed",
          "These notes have changed. Check the summary, then sync it again.",
        );

      const before = notes.syncedNoteUuid;
      // Null clears what the one before had and this one hasn't.
      const patch = {
        ...row,
        event_external_id: row.event_external_id ?? null,
        event_occurrence_date: row.event_occurrence_date ?? null,
        template_name: row.template_name ?? null,
      };
      if (before === undefined || !synced.update(TABLE, before, patch)) {
        // Deletes are final, so one removed on another device gets a new uuid.
        const uuid = before && !synced.isDeleted(TABLE, before) ? before : randomUUID();
        // The two databases can't change as one. Noted first, so that whatever happens in
        // between, there is never a copy that Cal doesn't know to remove.
        store.setPublication(notes, user, uuid);
        try {
          synced.insert(TABLE, { ...row, uuid });
        } catch (error) {
          store.forgetPublication(uuid);
          throw error;
        }
      }
      onStored();
      return notesOf(meetingId, noteId, user);
    },

    async unpublishSummary(meetingId, noteId) {
      notesOf(meetingId, noteId);
      store.unpublish(noteId);
      flush();
      onStored();
      return notesOf(meetingId, noteId, synced.user);
    },

    async removeAllSyncedSummaries() {
      store.unpublish();
      // Those sent from the user's other Macs too.
      const rows = synced.list(TABLE);
      synced.transaction(() => {
        for (const { uuid } of rows) synced.remove(TABLE, uuid);
      });
      flush();
      onStored();
      return rows.length;
    },
  };

  return { ...calls, flush: quietly };
}
