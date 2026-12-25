import { type CatalogModel, modelKey, normalizeEffort } from "@cal/ai";
import { Check, ChevronsUpDown } from "lucide-react";
import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { effortName } from "../lib/ai";
import { PickerPopover, returnFocus } from "./PickerPopover";

/*
 * How hard the model thinks, beside its ModelPicker. The levels are the model's own, from
 * its provider's list; a model without any has no such button. "Auto" (undefined) leaves
 * the setting out, so the provider decides.
 */

interface ModelEffortProps {
  model: CatalogModel | undefined;
  value: string | undefined;
  onChange: (effort: string | undefined) => void;
  // What it belongs to, e.g. "Meeting notes thinking effort".
  label: string;
  // These three: see ModelPicker.
  contained?: boolean;
  maxHeight?: number;
  returnFocusTo?: RefObject<HTMLElement | null>;
}

type Level = string | undefined;

const levelName = (level: Level) => (level === undefined ? "Auto" : effortName(level));

export function ModelEffort({
  model,
  value,
  onChange,
  label,
  contained = false,
  maxHeight = 300,
  returnFocusTo,
}: ModelEffortProps) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // An open list belongs to one model and its levels; when either changes, it closes.
  const offered = model && JSON.stringify([modelKey(model), model.capabilities.effortLevels]);
  const [lastOffered, setLastOffered] = useState(offered);
  if (offered !== lastOffered) {
    setLastOffered(offered);
    setOpen(false);
  }
  if (!model || model.capabilities.effortLevels.length === 0) return null;

  const { effortLevels, defaultEffort } = model.capabilities;
  // A level chosen for another model may not exist on this one.
  const current = normalizeEffort(model, value);
  return (
    <div className={contained ? "min-w-0" : "shrink-0"}>
      <button
        ref={button}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${label}: ${levelName(current)}`}
        onClick={() => setOpen(!open)}
        className="flex h-6 items-center gap-1 rounded-full bg-raised pr-1.5 pl-2.5 text-small text-ink shadow-[inset_0_0_0_1px_var(--cal-edge)] transition-colors duration-100 hover:bg-hover hover:duration-0"
      >
        {levelName(current)}
        <ChevronsUpDown
          size={12}
          strokeWidth={1.5}
          absoluteStrokeWidth
          className="shrink-0 text-ink-3"
        />
      </button>
      {open && (
        <EffortList
          levels={[undefined, ...effortLevels]}
          current={current}
          defaultEffort={defaultEffort}
          label={label}
          contained={contained}
          maxHeight={maxHeight}
          anchor={button}
          returnFocusTo={returnFocusTo}
          onClose={() => setOpen(false)}
          onPick={(level) => {
            setOpen(false);
            returnFocus(button, returnFocusTo);
            onChange(level);
          }}
        />
      )}
    </div>
  );
}

function EffortList({
  levels,
  current,
  defaultEffort,
  label,
  contained,
  maxHeight,
  anchor,
  returnFocusTo,
  onClose,
  onPick,
}: {
  levels: readonly Level[];
  current: Level;
  defaultEffort: Level;
  label: string;
  contained: boolean;
  maxHeight: number;
  anchor: RefObject<HTMLButtonElement | null>;
  returnFocusTo?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onPick: (level: Level) => void;
}) {
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState(levels.indexOf(current));
  const active = Math.max(0, Math.min(cursor, levels.length - 1));

  // Focused once, as it appears, so the arrow keys work at once.
  useEffect(() => list.current?.focus({ preventScroll: true }), []);
  // The highlight stays in sight when there are more levels than fit.
  useEffect(() => {
    list.current?.children[active]?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  return (
    <PickerPopover
      anchor={anchor}
      width={176}
      maxHeight={maxHeight}
      returnFocusTo={returnFocusTo}
      contained={contained}
      label={label}
      onClose={onClose}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown") setCursor(Math.min(levels.length - 1, active + 1));
        else if (event.key === "ArrowUp") setCursor(Math.max(0, active - 1));
        else if (event.key === "Enter" || event.key === " ") onPick(levels[active]);
        else return;
        event.preventDefault();
      }}
    >
      <div
        ref={list}
        role="listbox"
        aria-label={label}
        aria-activedescendant={`${id}-${active}`}
        tabIndex={0}
        className="min-h-0 overflow-y-auto p-1 outline-none"
      >
        {levels.map((level, index) => (
          <button
            type="button"
            role="option"
            id={`${id}-${index}`}
            aria-selected={level === current}
            tabIndex={-1}
            key={level ?? ""}
            onMouseMove={() => setCursor(index)}
            onClick={() => onPick(level)}
            className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-body text-ink ${
              index === active ? "bg-active" : ""
            }`}
          >
            <span className="w-3 shrink-0 text-accent">
              {level === current && <Check size={12} strokeWidth={2} absoluteStrokeWidth />}
            </span>
            <span className="flex-1">{levelName(level)}</span>
            {level === undefined && defaultEffort && (
              <span className="text-caption text-ink-3">{effortName(defaultEffort)}</span>
            )}
          </button>
        ))}
      </div>
    </PickerPopover>
  );
}
