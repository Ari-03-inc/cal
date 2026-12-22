import { timestampOf } from "@cal/ai";
import { createContext, type ReactNode, useContext } from "react";
import { highlighted } from "../../lib/meetingNotes";

// Pieces the panels of Meeting Notes share.

// Where the lines of the transcript start, by id, and how to go to one.
export const Transcript = createContext<{
  starts: ReadonlyMap<number, number>;
  goTo: (segmentId: number) => void;
}>({ starts: new Map(), goTo: () => undefined });

export const Notice = ({ children }: { children: ReactNode }) => (
  <p className="px-1 text-small text-ink-3">{children}</p>
);

export function Panel({
  title,
  controls,
  children,
}: {
  title: string;
  controls?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className="flex min-h-0 min-w-0 flex-col rounded-lg bg-canvas shadow-[inset_0_0_0_1px_var(--cal-grid)]"
    >
      <header className="flex min-h-9 shrink-0 items-center gap-2 px-3 pt-1.5">
        <h3 className="shrink-0 text-small font-semibold text-ink">{title}</h3>
        <div className="flex min-w-0 flex-1 items-center justify-end gap-2">{controls}</div>
      </header>
      {children}
    </section>
  );
}

// The times something was said, each a way to the line in the transcript. Lines of an older
// transcript are gone, and so are their times.
export function Evidence({ ids }: { ids: readonly number[] }) {
  const { starts, goTo } = useContext(Transcript);
  const cited = ids
    .flatMap((id) => {
      const startMs = starts.get(id);
      return startMs === undefined ? [] : [{ id, startMs }];
    })
    .sort((a, b) => a.startMs - b.startMs);
  if (cited.length === 0) return null;
  return (
    <span className="ml-1 inline-flex flex-wrap gap-1 align-middle">
      {cited.map(({ id, startMs }) => (
        <button
          key={id}
          type="button"
          data-evidence={id}
          aria-label={`Go to ${timestampOf(startMs)} in the transcript`}
          onClick={() => goTo(id)}
          className="rounded-sm px-1 text-caption text-ink-2 shadow-[inset_0_0_0_1px_var(--cal-edge)] tnum hover:bg-active hover:text-ink"
        >
          {timestampOf(startMs)}
        </button>
      ))}
    </span>
  );
}

export function Highlighted({ text, query }: { text: string; query: string }) {
  return highlighted(text, query).map(({ text: part, match }, index) =>
    match ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: parts of one text, in order.
      <mark key={index} className="rounded-xs bg-warning/30 text-ink">
        {part}
      </mark>
    ) : (
      part
    ),
  );
}
