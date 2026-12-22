import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { trapTab } from "./ui";

/*
 * The floating panel of the model and effort pickers. Normally it floats over the window
 * beside its button, outside any scrolling or clipping parent. `contained` puts it in the
 * layout right after the button instead, so a parent that is sized by its content (the
 * capture panel, whose window follows it) grows to hold it. There it is as wide as that parent
 * allows, up to `width`.
 *
 * Its keys never reach what's behind it: Escape closes only this panel.
 */

const GAP = 4;
const EDGE = 8;
const MAX_HEIGHT = 380;

// Gives focus back once a picker closes: to `returnFocusTo` when there is one on the page,
// otherwise to the picker's button.
export const returnFocus = (
  anchor: RefObject<HTMLElement | null>,
  returnFocusTo?: RefObject<HTMLElement | null>,
) => (returnFocusTo?.current ?? anchor.current)?.focus();

interface PickerPopoverProps {
  // The button that opened it; gets focus back on Escape, unless `returnFocusTo` does.
  anchor: RefObject<HTMLButtonElement | null>;
  returnFocusTo?: RefObject<HTMLElement | null>;
  width: number;
  maxHeight?: number;
  contained?: boolean;
  label: string;
  onClose: () => void;
  // The panel's own keys, after Escape and Tab.
  onKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}

interface Place {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

// Under the button, or over it when there's more room there, and inside the window.
function placeBeside(button: HTMLElement, width: number, maxHeight: number): Place {
  const rect = button.getBoundingClientRect();
  const below = window.innerHeight - rect.bottom - GAP - EDGE;
  const above = rect.top - GAP - EDGE;
  const left = Math.max(EDGE, Math.min(rect.left, window.innerWidth - width - EDGE));
  return below >= maxHeight || below >= above
    ? { left, top: rect.bottom + GAP, maxHeight: Math.max(0, Math.min(maxHeight, below)) }
    : {
        left,
        bottom: window.innerHeight - rect.top + GAP,
        maxHeight: Math.max(0, Math.min(maxHeight, above)),
      };
}

export function PickerPopover({
  anchor,
  returnFocusTo,
  width,
  maxHeight = MAX_HEIGHT,
  contained = false,
  label,
  onClose,
  onKeyDown,
  children,
}: PickerPopoverProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<Place | null>(null);

  useLayoutEffect(() => {
    if (contained) return;
    const update = () => {
      if (anchor.current) setPlace(placeBeside(anchor.current, width, maxHeight));
    };
    update();
    window.addEventListener("resize", update);
    // Scrolling anything behind moves the button.
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [anchor, contained, width, maxHeight]);

  useEffect(() => {
    const away = (event: PointerEvent) => {
      const target = event.target as Node;
      // The button closes it by itself.
      if (!ref.current?.contains(target) && !anchor.current?.contains(target)) onClose();
    };
    window.addEventListener("pointerdown", away);
    return () => window.removeEventListener("pointerdown", away);
  }, [anchor, onClose]);

  const panel = (
    <div
      ref={ref}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      data-picker={contained ? "contained" : "floating"}
      data-dense
      onKeyDown={(event) => {
        // Escape and Enter that only end an IME composition belong to the text field.
        const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
        event.stopPropagation();
        // React's call already does this; spelled out because the window's shortcuts rely on it.
        event.nativeEvent.stopPropagation();
        if (composing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
          returnFocus(anchor, returnFocusTo);
        } else if (event.key === "Tab") trapTab(event);
        else onKeyDown?.(event);
      }}
      className={`pop-in flex flex-col overflow-hidden rounded-lg bg-raised text-ink shadow-float outline-none ${
        contained ? "relative w-full" : "fixed z-50"
      }`}
      style={contained ? { maxWidth: width, maxHeight } : { width, ...(place ?? { maxHeight }) }}
    >
      {children}
    </div>
  );
  return contained ? panel : createPortal(panel, document.body);
}
