import { type AiRole, type AiState, type ModelRef, resolveModelSelection } from "@cal/ai";
import { type AskAiPhase, type ReviewLine, reviewProposal } from "@cal/app-core";
import { Sparkles, TriangleAlert } from "lucide-react";
import type { RefObject } from "react";
import { ModelEffort } from "./ModelEffort";
import { ModelPicker } from "./ModelPicker";
import { Keycaps } from "./ui";

/*
 * What Quick Entry shows for Ask AI: the controls in its footer, and what came back, to be
 * reviewed before anything is saved. The asking itself is `useAskAi` in app-core.
 */

// This request's own model and effort; without one, the role's default. An effort of ""
// is Auto, which no model lists as a level.
export interface ModelOverride {
  model?: ModelRef;
  effort?: string;
}

export const ASK_KEYS = "alt+enter";
const ROLE: AiRole = "fast";

interface AskAiControlsProps {
  state: AiState;
  override: ModelOverride;
  onOverride: (override: ModelOverride) => void;
  disabled: boolean;
  onAsk: () => void;
  // Quick Entry's text field, which keeps the focus.
  input: RefObject<HTMLElement | null>;
  // For the capture panel, whose window is as tall as its content.
  contained?: boolean;
  onManage?: () => void;
}

export function AskAiControls({
  state,
  override,
  onOverride,
  disabled,
  onAsk,
  input,
  contained,
  onManage,
}: AskAiControlsProps) {
  const selection = resolveModelSelection(state, ROLE, override);
  const picker = { contained, returnFocusTo: input, ...(contained && { maxHeight: 300 }) };
  return (
    <>
      <ModelPicker
        state={state}
        // The model that will run. The saved one is named only when nothing can run.
        value={override.model ?? selection?.model ?? state.preferences.defaults[ROLE]?.model}
        onChange={({ connectionId, modelId }) =>
          onOverride({ ...override, model: { connectionId, modelId } })
        }
        label="Model for this request"
        onManage={onManage}
        {...picker}
      />
      <ModelEffort
        model={selection?.model}
        value={selection?.effort}
        onChange={(effort = "") => onOverride({ ...override, effort })}
        label="Effort for this request"
        {...picker}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={onAsk}
        className="flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-small font-medium text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] transition-colors duration-100 hover:bg-hover hover:duration-0 disabled:opacity-50 disabled:hover:bg-transparent"
      >
        <Sparkles size={12} strokeWidth={1.5} absoluteStrokeWidth />
        Ask AI
        <Keycaps binding={ASK_KEYS} />
      </button>
    </>
  );
}

const action =
  "h-6 shrink-0 rounded-md px-2 text-small font-medium text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] hover:bg-hover";

// One change under review, with everything it sets.
export function ChangeItem({ line: { key, text, details } }: { line: ReviewLine }) {
  return (
    <li data-change={key} className="rounded-md bg-hover px-2.5 py-1.5">
      <div className="text-body text-ink tnum">{text}</div>
      {details && (
        <div className="whitespace-pre-wrap break-words text-small text-ink-3 tnum">{details}</div>
      )}
    </li>
  );
}

export function Warning({ text }: { text: string }) {
  return (
    <p className="flex gap-1.5 text-small text-ink-2 tnum">
      <TriangleAlert
        size={14}
        strokeWidth={1.5}
        absoluteStrokeWidth
        className="mt-px shrink-0 text-warning"
      />
      {text}
    </p>
  );
}

// What happens with the question: under way, answered with changes to review, or failed.
export function AskAiResult({
  phase,
  names,
  onCancel,
  onRetry,
}: {
  phase: AskAiPhase;
  // Projects and areas the changes may name.
  names: readonly { uuid: string; title: string }[];
  onCancel: () => void;
  onRetry: () => void;
}) {
  if (phase.kind === "idle") return null;
  if (phase.kind === "working")
    return (
      <div role="status" className="flex min-h-10 items-center gap-2 px-4 py-2">
        <span className="flex-1 text-small text-ink-2 motion-safe:animate-pulse">Asking…</span>
        <button type="button" onClick={onCancel} className={action}>
          Cancel
        </button>
      </div>
    );
  if (phase.kind === "error")
    return (
      <div className="flex min-h-10 items-center gap-2 px-4 py-2">
        <p role="alert" className="min-w-0 flex-1 text-small text-danger">
          {phase.message}
        </p>
        <button type="button" onClick={onRetry} className={action}>
          Try again
        </button>
      </div>
    );
  const { proposal, summary, clarification } = phase;
  const { changes, warnings } = reviewProposal(proposal, names);
  return (
    <section
      aria-label="Proposed changes"
      className="flex max-h-72 flex-col gap-2 overflow-y-auto px-4 py-3"
    >
      <div role="status" className="flex flex-col gap-1">
        {clarification && <p className="text-body text-ink">{clarification}</p>}
        {summary && <p className="text-small text-ink-2">{summary}</p>}
        {changes.length === 0 && !clarification && (
          <p className="text-small text-ink-2">Nothing to change.</p>
        )}
      </div>
      {changes.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {changes.map((line) => (
            <ChangeItem key={line.key} line={line} />
          ))}
        </ul>
      )}
      {warnings.map((warning) => (
        <Warning key={warning} text={warning} />
      ))}
    </section>
  );
}

// The footer while changes are being reviewed.
export function AskAiReviewBar({
  canApply,
  question,
  onApply,
  onBack,
}: {
  canApply: boolean;
  // Whether the model asked something, which has to be answered first.
  question: boolean;
  onApply: () => void;
  onBack: () => void;
}) {
  return (
    <>
      <span className="flex-1">
        {question
          ? "Go back and answer in your text, then ask again"
          : "Nothing is saved until you apply it"}
      </span>
      <button type="button" onClick={onBack} className={`flex items-center gap-1.5 ${action}`}>
        Back
        <Keycaps binding="escape" />
      </button>
      <button
        type="button"
        disabled={!canApply}
        onClick={onApply}
        className="flex h-6 shrink-0 items-center gap-1.5 rounded-md bg-accent-solid px-2 text-small font-medium text-white disabled:opacity-50"
      >
        Apply
        <Keycaps binding="enter" />
      </button>
    </>
  );
}
