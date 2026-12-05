/**
 * The base class of every element of the library. Contract: `docs/SITES.md`,
 * 2.4 ("Rules common to all elements") and 2.5.
 *
 * - Light DOM only: an element renders into its own children, never attaches
 *   a shadow root and never injects styles.
 * - State: {@link SsElement.setState} reflects it in `data-ss-state` and
 *   dispatches a bubbling `ss-state` `CustomEvent` with `{ state, error? }`.
 * - Rendering: {@link SsElement.renderer} is an `ItemRenderer` created at the
 *   first connection, so the loading placeholder is what the author wrote.
 * - Loading: {@link SsElement.refresh} runs {@link SsElement.load} again;
 *   an older run that finishes late is ignored (`isCurrent()` is false).
 *   Errors thrown by `load` put the element in state `error`.
 * - Cleanup: functions given to {@link SsElement.onCleanup} run when the
 *   element is disconnected or before the next load (subscriptions, timers).
 *
 * @module
 */
import { type DefaultMarkup, type Item, ItemRenderer } from "./bind.ts";
import { appBase, nodeOf, nodeStatus } from "./node.ts";
import type { ItemContext } from "./fields.ts";
import { documentLanguage } from "./fields.ts";
import { getViewer, onViewer, type Viewer } from "./viewer.ts";

/** States every element has (2.4); elements add their own. */
export type BaseState = "loading" | "ready" | "empty" | "error";

/** `detail` of the `ss-state` event. */
export interface StateDetail {
  state: string;
  error?: string;
}

/** The base class; see the module documentation. */
export abstract class SsElement extends HTMLElement {
  /** `data-ss-for` values of the element's item templates (2.5, 2.16). */
  static forNames: readonly string[] = [];
  /** Whether {@link load} runs again when the viewer or role changes. */
  static viewerDependent = false;

  #renderer?: ItemRenderer;
  #state?: string;
  #error?: string;
  #generation = 0;
  #cleanups: (() => void)[] = [];
  #viewerOff?: () => void;
  #initialized = false;

  /** The renderer of this element (created at the first connection). */
  get renderer(): ItemRenderer {
    if (!this.#renderer) {
      const forNames = (this.constructor as typeof SsElement).forNames;
      this.#renderer = new ItemRenderer(this, forNames);
    }
    return this.#renderer;
  }

  /** The current state, `undefined` before the first. */
  get state(): string | undefined {
    return this.#state;
  }

  /** The node of this element (2.4), or `null`. */
  get node(): string | null {
    return nodeOf(this);
  }

  /** The viewer. */
  get viewer(): Viewer {
    return getViewer();
  }

  /** Set the state; dispatches `ss-state` when state or error changed. */
  setState(state: string, error?: string): void {
    if (state === this.#state && error === this.#error) return;
    this.#state = state;
    this.#error = error;
    this.setAttribute("data-ss-state", state);
    const detail: StateDetail = error === undefined
      ? { state }
      : { state, error };
    this.dispatchEvent(
      new CustomEvent("ss-state", { bubbles: true, detail }),
    );
  }

  connectedCallback(): void {
    // Connected while the parser is still adding the children: wait for them.
    const doc = this.ownerDocument;
    if (!this.#initialized && doc.readyState === "loading") {
      doc.addEventListener("DOMContentLoaded", () => {
        if (this.isConnected) this.connectedCallback();
      }, { once: true });
      return;
    }
    if (!this.#initialized) {
      this.#initialized = true;
      void this.renderer; // capture templates and the placeholder now
      this.setup();
    }
    // Load again when the viewer changes: always for elements that show
    // something of the viewer, otherwise after an error (the owner may have
    // signed in to a node whose graph is not public).
    const type = this.constructor as typeof SsElement;
    if (!this.#viewerOff) {
      const keyOf = (viewer: Viewer) =>
        `${viewer.pubkey}:${viewer.role}:${viewer.roles.join(" ")}`;
      let last = keyOf(getViewer());
      this.#viewerOff = onViewer((viewer) => {
        const key = keyOf(viewer);
        if (key === last) return;
        last = key;
        if (type.viewerDependent || this.#state === "error") {
          void this.refresh();
        }
      });
    }
    void this.refresh();
  }

  disconnectedCallback(): void {
    this.#generation++;
    this.#viewerOff?.();
    this.#viewerOff = undefined;
    this.#runCleanups();
  }

  attributeChangedCallback(
    _name: string,
    oldValue: string | null,
    newValue: string | null,
  ): void {
    if (this.#initialized && this.isConnected && oldValue !== newValue) {
      void this.refresh();
    }
  }

  #runCleanups(): void {
    const list = this.#cleanups;
    this.#cleanups = [];
    for (const cleanup of list) {
      try {
        cleanup();
      } catch (error) {
        console.error(error);
      }
    }
  }

  /** Run `cleanup` when the element is disconnected or loads again. */
  onCleanup(cleanup: () => void): void {
    this.#cleanups.push(cleanup);
  }

  /** Load again. Resolves when this run is done (or superseded). */
  async refresh(): Promise<void> {
    this.#runCleanups();
    const generation = ++this.#generation;
    const isCurrent = () => generation === this.#generation && this.isConnected;
    if (this.#state === undefined) this.setState("loading");
    try {
      await this.load(isCurrent);
    } catch (error) {
      if (isCurrent()) this.showError(error);
    }
  }

  /** Called once, at the first connection, after the renderer exists. */
  protected setup(): void {}

  /**
   * Load and render. Check `isCurrent()` after every `await` and stop when it
   * is false. Throw to show an error.
   */
  protected abstract load(isCurrent: () => boolean): Promise<void>;

  /** State `error` with the message of `error`, rendered as 2.5 says. */
  showError(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.renderer.renderError(message);
    this.setState("error", message);
  }

  /**
   * Render `items` (state `ready`), or the empty template (state `empty`)
   * when there are none.
   */
  showItems(items: readonly Item[], defaultMarkup?: DefaultMarkup): void {
    if (items.length === 0) {
      this.renderer.renderEmpty();
      this.setState("empty");
      return;
    }
    this.renderer.renderItems(items, defaultMarkup);
    this.setState("ready");
  }

  /** The node, or an error for site content elements without one (2.4). */
  requireNode(): string {
    const node = this.node;
    if (!node) throw new Error('No node: name one with <meta name="ss-node">');
    return node;
  }

  /** What items of this element need: link patterns, the node's web client, the language. */
  async itemContext(node: string | null = this.node): Promise<ItemContext> {
    let base: string | null = null;
    if (node) {
      try {
        base = appBase(node, await nodeStatus(node));
      } catch {
        base = null;
      }
    }
    return {
      appBase: base,
      itemUrl: this.getAttribute("item-url"),
      profileUrl: this.getAttribute("profile-url"),
      lang: documentLanguage(),
      base: this.baseURI,
    };
  }

  /** A boolean attribute: present and not `"false"`. */
  flag(name: string): boolean {
    const value = this.getAttribute(name);
    return value !== null && value !== "false";
  }

  /**
   * An integer attribute within `[min, max]`, else `fallback`. A missing,
   * empty or whitespace-only value (a bare boolean attribute such as
   * `<ss-event thread>`, SITES.md 2.7) gives `fallback`, not 0.
   */
  intAttribute(
    name: string,
    fallback: number,
    min: number,
    max: number,
  ): number {
    const raw = this.getAttribute(name);
    if (raw === null || raw.trim() === "") return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value)) return fallback;
    return Math.min(max, Math.max(min, value));
  }
}

/** Define `name` once (a second definition of the library is ignored). */
export function defineElement(
  name: string,
  constructor: CustomElementConstructor,
): void {
  if (!globalThis.customElements?.get(name)) {
    globalThis.customElements?.define(name, constructor);
  }
}
