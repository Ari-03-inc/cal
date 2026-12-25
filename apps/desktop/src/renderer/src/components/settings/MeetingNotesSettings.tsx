import { useTable } from "@cal/app-core";
import { type FormEvent, useState } from "react";
import type { MeetingTemplate } from "../../../../shared/meetings";
import { type Account, mustSignIn } from "../../lib/account";
import { notesActions, useNotesState } from "../../lib/meetingNotes";
import { showToast } from "../../lib/toast";
import { toggleOverlay } from "../../lib/ui";
import { Select, Switch } from "../ui";
import {
  ConfirmButton,
  closeOnEscape,
  Field,
  fieldClass,
  Group,
  Row,
  RowButton,
  SubmitButton,
} from "./controls";

/*
 * Settings > Meetings, the part on AI meeting notes: when they are made, the templates they
 * follow, and the summaries sent to the user's other devices.
 */

export function NotesSettings({ account }: { account: Account }) {
  const state = useNotesState();
  const synced = useTable("meeting_notes").rows.length;
  const signIn = mustSignIn(account);
  if (!state) return null;
  const { prefs, templates } = state;
  return (
    <>
      <Group title="AI meeting notes">
        <Row
          label="Auto-summarize after transcription"
          note="Sends each new transcript and your notes for that meeting to the provider of the Meeting notes model you have in Settings > AI at that time"
        >
          <Switch
            checked={prefs.autoSummarize}
            onChange={(autoSummarize) => void notesActions.setPrefs({ autoSummarize })}
            label="Auto-summarize after transcription"
          />
        </Row>
        <Row label="Default template">
          <Select
            value={prefs.defaultTemplateId}
            options={templates.map(({ id, name }) => ({ value: id, label: name }))}
            onChange={(defaultTemplateId) => void notesActions.setPrefs({ defaultTemplateId })}
            label="Default template"
            width={170}
          />
        </Row>
        <Row
          label="Sync approved summaries to iPhone & iPad"
          note="Off, notes stay on this Mac. On, each meeting gets a button that shows its summary, up to 32 KiB of text with any names in it, and sends it to Cal's server and your other devices once you approve it. Audio, transcripts, action items, attendee lists and links are never sent."
        >
          <Switch
            checked={prefs.syncSummaries}
            onChange={(syncSummaries) => void notesActions.setPrefs({ syncSummaries })}
            label="Sync approved summaries to iPhone & iPad"
          />
        </Row>
        {signIn && (
          <Row
            label="Not signed in"
            note="Syncing summaries needs you to be signed in. Until then, none are sent."
          >
            <RowButton onClick={() => toggleOverlay("signIn")}>Sign in…</RowButton>
          </Row>
        )}
        {synced > 0 && (
          <Row
            label="Synced summaries"
            note={
              signIn
                ? `${synced} saved to sync. Removing them keeps the notes on this Mac, and reaches your other devices once you sign in.`
                : `${synced} on your other devices or on the way there. Removing them keeps the notes on this Mac.`
            }
          >
            <ConfirmButton
              label="Remove all"
              confirm="Remove all synced summaries"
              onConfirm={() =>
                void window.cal.meetings.removeAllSyncedSummaries().then(
                  () =>
                    showToast(
                      signIn
                        ? "Removed here. Sign in to remove them from your other devices."
                        : "Synced summaries removed.",
                    ),
                  () => showToast("Couldn't remove every synced summary. Try again."),
                )
              }
            />
          </Row>
        )}
      </Group>
      <Group title="Note templates">
        {templates.map((template) => (
          <TemplateRow key={template.id} template={template} />
        ))}
        <NewTemplate />
      </Group>
    </>
  );
}

function TemplateRow({ template }: { template: MeetingTemplate }) {
  const { id, name, description, builtIn } = template;
  // As in AddCustomModel: undefined until first opened.
  const [open, setOpen] = useState<boolean>();
  if (open) return <TemplateForm template={template} onClose={() => setOpen(false)} />;
  return (
    <Row label={name} note={description}>
      <RowButton label={`Edit ${name}`} autoFocus={open === false} onClick={() => setOpen(true)}>
        Edit
      </RowButton>
      {!builtIn && (
        <ConfirmButton
          label="Delete"
          of={name}
          onConfirm={() => void notesActions.deleteTemplate(id)}
        />
      )}
    </Row>
  );
}

function NewTemplate() {
  const [open, setOpen] = useState<boolean>();
  if (open) return <TemplateForm onClose={() => setOpen(false)} />;
  return (
    <div className="border-t border-grid px-3 py-2">
      <RowButton onClick={() => setOpen(true)} autoFocus={open === false}>
        New template…
      </RowButton>
    </div>
  );
}

function TemplateForm({ template, onClose }: { template?: MeetingTemplate; onClose: () => void }) {
  const [name, setName] = useState(template?.name ?? "");
  const [description, setDescription] = useState(template?.description ?? "");
  const [sections, setSections] = useState(template?.sections.join("\n") ?? "");
  const [instructions, setInstructions] = useState(template?.instructions ?? "");
  const [saving, setSaving] = useState(false);
  const headings = sections
    .split("\n")
    .map((each) => each.trim())
    .filter(Boolean);
  const ready = name.trim() !== "" && headings.length > 0 && headings.length <= 12 && !saving;
  const finish = async (change: Promise<boolean>) => {
    setSaving(true);
    if (await change) onClose();
    else setSaving(false);
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!ready) return;
    void finish(
      notesActions.saveTemplate({
        id: template?.id ?? crypto.randomUUID(),
        name: name.trim(),
        description: description.trim(),
        sections: headings,
        instructions: instructions.trim(),
      }),
    );
  };
  return (
    <form
      onSubmit={save}
      onKeyDown={closeOnEscape(onClose)}
      aria-label={template ? `Edit ${template.name}` : "New template"}
      className="flex flex-col gap-2 border-t border-grid p-3"
    >
      <Field label="Name">
        <input
          // biome-ignore lint/a11y/noAutofocus: the form opens on a click, to be filled in.
          autoFocus
          maxLength={80}
          value={name}
          onChange={(event) => setName(event.target.value)}
          className={fieldClass}
        />
      </Field>
      <Field label="Description">
        <input
          maxLength={300}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          className={fieldClass}
        />
      </Field>
      <Field label="Sections, one per line (up to 12)">
        <textarea
          rows={4}
          value={sections}
          onChange={(event) => setSections(event.target.value)}
          className={`${fieldClass} h-auto! py-1`}
        />
      </Field>
      <Field label="Instructions for the model">
        <textarea
          rows={4}
          maxLength={4000}
          value={instructions}
          onChange={(event) => setInstructions(event.target.value)}
          className={`${fieldClass} h-auto! py-1`}
        />
      </Field>
      <div className="flex items-center gap-2">
        <span className="flex-1">
          {template?.builtIn && (
            <RowButton
              disabled={saving}
              label={`Reset ${template.name} to default`}
              onClick={() => void finish(notesActions.resetTemplate(template.id))}
            >
              Reset to default
            </RowButton>
          )}
        </span>
        <RowButton onClick={onClose}>Cancel</RowButton>
        <SubmitButton disabled={!ready}>{template ? "Save" : "Add template"}</SubmitButton>
      </div>
    </form>
  );
}
