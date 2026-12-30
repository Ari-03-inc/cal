import { ChevronRight } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, type ReactNode, useId, useState } from "react";

/*
 * Layout pieces every settings section shares: a group with a caption heading, and a
 * row with the setting's name (and an optional one-line note) on the left and its
 * control on the right. Rows are 44px with a hairline between them.
 */

export function Group({
  title,
  note,
  children,
}: {
  title?: string;
  // On everything in the group, under its title.
  note?: string;
  children: ReactNode;
}) {
  return (
    <section className="mb-6">
      {title && <h3 className="mb-1 px-1 text-caption font-medium text-ink-3">{title}</h3>}
      {note && <p className="mb-1.5 px-1 text-small text-ink-2">{note}</p>}
      <div className="rounded-lg shadow-[inset_0_0_0_1px_var(--cal-grid)]">{children}</div>
    </section>
  );
}

// One line under a section's title on what the section is for.
export function Intro({ children }: { children: ReactNode }) {
  return <p className="-mt-3 mb-5 text-small text-ink-2">{children}</p>;
}

// The row that shows and hides what follows it.
export function DisclosureButton({
  label,
  trailing,
  open,
  controls,
  onToggle,
}: {
  label: string;
  // After the label, on the same line.
  trailing?: ReactNode;
  open: boolean;
  // The id of what it shows.
  controls: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
      className="flex min-h-11 w-full items-center gap-2 rounded-lg px-3 text-left text-body text-ink hover:bg-hover"
    >
      <ChevronRight
        size={12}
        strokeWidth={1.5}
        absoluteStrokeWidth
        className={`shrink-0 text-ink-3 ${open ? "rotate-90" : ""}`}
      />
      {label}
      {trailing}
    </button>
  );
}

// Rows that stay out of sight until asked for.
export function Disclosure({
  label,
  trailing,
  defaultOpen = false,
  children,
}: {
  label: string;
  trailing?: ReactNode;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className="border-grid [&:not(:first-child)]:border-t">
      <h4>
        <DisclosureButton
          label={label}
          trailing={trailing}
          open={open}
          controls={id}
          onToggle={() => setOpen(!open)}
        />
      </h4>
      {open && (
        <div id={id} className="border-t border-grid">
          {children}
        </div>
      )}
    </div>
  );
}

interface RowProps {
  label: string;
  note?: string;
  // For what the note describes elsewhere.
  noteId?: string;
  children: ReactNode;
}

export function Row({ label, note, noteId, children }: RowProps) {
  return (
    <div className="flex min-h-11 items-center gap-4 px-3 py-2 [&+&]:border-t [&+&]:border-grid">
      <div className="min-w-0 flex-1">
        <div className="text-body text-ink">{label}</div>
        {note && (
          <div id={noteId} className="text-small text-ink-3">
            {note}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  );
}

// A secondary 24px button for actions inside a row.
export function RowButton({
  onClick,
  children,
  label,
  danger,
  disabled,
  autoFocus,
}: {
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
  // Its name for screen readers, when its words alone don't say what it acts on.
  label?: string;
  danger?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      // biome-ignore lint/a11y/noAutofocus: for a button that takes the place of the one just pressed.
      autoFocus={autoFocus}
      className={`h-6 rounded-md px-2 text-small font-medium shadow-[inset_0_0_0_1px_var(--cal-edge)] transition-colors duration-100 hover:bg-hover hover:duration-0 disabled:opacity-50 disabled:hover:bg-transparent ${
        danger ? "text-danger" : "text-ink"
      }`}
    >
      {children}
    </button>
  );
}

// A RowButton that asks first: one click turns it into the question, another does it.
export function ConfirmButton({
  label,
  confirm = label,
  of,
  onConfirm,
}: {
  label: string;
  // What it acts on, for screen readers, where there are several like it.
  of?: string;
  // The second click's words, e.g. "Remove all".
  confirm?: string;
  onConfirm: () => void;
}) {
  // Undefined until first asked. After an answer the button takes back the focus.
  const [asking, setAsking] = useState<boolean>();
  const named = (words: string) => of && `${words} ${of}`;
  if (!asking)
    return (
      <RowButton
        danger
        label={named(label)}
        autoFocus={asking === false}
        onClick={() => setAsking(true)}
      >
        {label}
      </RowButton>
    );
  return (
    <>
      <RowButton
        danger
        label={named(confirm)}
        onClick={(event) => {
          // The second half of a double click on the first button isn't an answer.
          if (event.detail > 1) return;
          setAsking(false);
          onConfirm();
        }}
      >
        {confirm}
      </RowButton>
      <RowButton autoFocus label={of && `Cancel, keep ${of}`} onClick={() => setAsking(false)}>
        Cancel
      </RowButton>
    </>
  );
}

// Pieces of the small forms that open inside a group.
export const fieldClass =
  "h-7 w-full min-w-0 rounded-md bg-hover px-2 text-body text-ink outline-none placeholder:text-ink-3 focus-visible:shadow-[inset_0_0_0_2px_var(--cal-accent)]";

// Escape in a form closes that form alone, not Settings around it.
export const closeOnEscape = (close: () => void) => (event: KeyboardEvent) => {
  if (event.key !== "Escape") return;
  event.stopPropagation();
  // One that only ends an IME composition belongs to the text field.
  if (event.nativeEvent.isComposing) return;
  event.preventDefault();
  close();
};

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is the child.
    <label className="flex flex-col gap-1">
      <span className="text-small text-ink-2">{label}</span>
      {children}
    </label>
  );
}

// The accent button: submits the form around it, or does `onClick`.
export function SubmitButton({
  disabled,
  onClick,
  children,
}: {
  disabled?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type={onClick ? "button" : "submit"}
      disabled={disabled}
      onClick={onClick}
      className="h-6 rounded-md bg-accent-solid px-2.5 text-small font-medium text-white disabled:opacity-50"
    >
      {children}
    </button>
  );
}
