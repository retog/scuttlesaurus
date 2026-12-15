/**
 * A small menu behind an icon button (the ARIA menu button pattern): the
 * trigger has `aria-haspopup="menu"` and `aria-expanded`, the list is
 * `role="menu"` with `role="menuitem"` buttons. Opening it focuses the first
 * enabled item; the arrow keys, Home and End move between items; Escape, a
 * click outside, Tab or choosing an item close it, and focus goes back to the
 * trigger (except after Tab or an outside click, which move it elsewhere).
 * The list opens below the trigger, aligned to its right edge, and above it
 * when there is no room below; on a narrow screen it moves right so that it
 * is not cut off at the left edge.
 *
 * @module
 */
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

/** One entry of a {@link Menu}. */
export interface MenuItem {
  /** Stable key of the item. */
  key: string;
  label: ComponentChildren;
  /** A second, smaller line under the label. */
  detail?: ComponentChildren;
  icon?: ComponentChildren;
  disabled?: boolean;
  /** Runs after the menu has closed and focus is back on the trigger. */
  onSelect: () => void;
}

/** Props of {@link Menu}. */
export interface MenuProps {
  /** Accessible name of the trigger, e.g. "More actions for Kim". */
  label: string;
  /** The trigger's icon. */
  icon: ComponentChildren;
  items: readonly MenuItem[];
  class?: string;
}

/** The index of the next enabled item from `from` in direction `step`. */
export function nextEnabled(
  disabled: readonly boolean[],
  from: number,
  step: 1 | -1,
): number {
  const n = disabled.length;
  for (let i = 1; i <= n; i++) {
    const at = ((from + step * i) % n + n) % n;
    if (!disabled[at]) return at;
  }
  return -1;
}

/**
 * How far to move a list spanning `left`..`right` to the right so that it
 * keeps `margin` from the left edge of a `viewport` wide screen, without
 * pushing it past the right margin.
 */
export function clampShift(
  left: number,
  right: number,
  viewport: number,
  margin: number,
): number {
  if (left >= margin) return 0;
  return Math.max(0, Math.min(margin - left, viewport - margin - right));
}

/** An icon button with a menu; renders nothing without items. */
export function Menu({ label, icon, items, class: cls }: MenuProps) {
  const [open, setOpen] = useState(false);
  const [above, setAbove] = useState(false);
  const [shift, setShift] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useRef(`menu-${Math.random().toString(36).slice(2, 9)}`);

  const buttons = () => [
    ...(list.current?.querySelectorAll<HTMLButtonElement>(
      "[role='menuitem']",
    ) ?? []),
  ];

  const focusAt = (index: number) => buttons()[index]?.focus();

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  };

  // Outside clicks close it; so does focus leaving the menu (Tab).
  useEffect(() => {
    if (!open) return;
    const onPointer = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [open]);

  // Open below the trigger, or above it when there is no room below; focus
  // the first enabled item.
  useLayoutEffect(() => {
    if (!open) return;
    const rect = trigger.current?.getBoundingClientRect();
    const height = list.current?.offsetHeight ?? 0;
    const width = list.current?.offsetWidth ?? 0;
    const viewport = globalThis.innerHeight ?? 0;
    setAbove(
      rect !== undefined && rect.bottom + height + 8 > viewport &&
        rect.top - height - 8 > 0,
    );
    // Right-aligned to the trigger, the list may run off the left edge of a
    // narrow screen: move it right as far as needed, staying on screen.
    setShift(
      rect === undefined ? 0 : clampShift(
        rect.right - width,
        rect.right,
        globalThis.innerWidth ?? 0,
        8,
      ),
    );
    focusAt(nextEnabled(items.map((i) => !!i.disabled), -1, 1));
  }, [open]);

  if (items.length === 0) return null;

  const onKey = (event: KeyboardEvent) => {
    const all = buttons();
    const current = all.indexOf(document.activeElement as HTMLButtonElement);
    const disabled = items.map((i) => !!i.disabled);
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      case "ArrowDown":
        event.preventDefault();
        focusAt(nextEnabled(disabled, current, 1));
        return;
      case "ArrowUp":
        event.preventDefault();
        focusAt(nextEnabled(disabled, current < 0 ? 0 : current, -1));
        return;
      case "Home":
        event.preventDefault();
        focusAt(nextEnabled(disabled, -1, 1));
        return;
      case "End":
        event.preventDefault();
        focusAt(nextEnabled(disabled, 0, -1));
        return;
      case "Tab":
        close(false);
        return;
    }
  };

  return (
    <div
      class={`menu${cls ? " " + cls : ""}`}
      ref={root}
      onKeyDown={onKey as unknown as (e: Event) => void}
    >
      <button
        ref={trigger}
        type="button"
        class={`icon-btn icon-btn--ghost icon-btn--md${open ? " is-open" : ""}`}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id.current : undefined}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        {icon}
      </button>
      {open && (
        <div
          ref={list}
          id={id.current}
          class={`menu__list${above ? " menu__list--above" : ""}`}
          role="menu"
          aria-label={label}
          style={shift ? { right: `${-shift}px` } : undefined}
        >
          {items.map((item) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              class="menu__item"
              tabIndex={-1}
              disabled={item.disabled}
              aria-disabled={item.disabled || undefined}
              onClick={() => {
                if (item.disabled) return;
                close(true);
                item.onSelect();
              }}
            >
              {item.icon && (
                <span class="menu__icon" aria-hidden="true">{item.icon}</span>
              )}
              <span class="menu__text">
                <span class="menu__label">{item.label}</span>
                {item.detail && <span class="menu__detail">{item.detail}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
