/**
 * `<ss-relays>`: the viewer's relay settings. Contract: `docs/SITES.md`,
 * 2.12 (`<ss-relays>`).
 *
 * One item per relay, home relays included, with the fields `url`, `group`
 * (`home`, `manual` or `nip65`), `read` and `write` (`true` or absent) and
 * `state` (`connected`, `connecting`, `failed`; absent for a relay that is
 * not in use). Parts: `url` (an input),
 * `add`, `nip65` and `home` (checkboxes); inside an item `remove`, `read` and
 * `write` (checkboxes), usable for `manual` entries only (for the others
 * they are disabled, and `remove` is hidden). Usable without a viewer,
 * except for the `nip65` part.
 *
 * A change is stored at once, takes effect in every element of the page and
 * is dispatched as `ss-relays` on `document` (`relays.ts`).
 *
 * The element keeps a connection, to show its state, only to the listed
 * relays that are in use: the home relays and the effective viewer relays
 * (2.12: normalized, `wss:` only unless the page is not served over HTTPS,
 * at most 8 read and 8 write relays). The other rows are listed, so that
 * the viewer can see and remove them, but never contacted (2.12: no relay
 * that is neither a home relay nor a viewer relay).
 *
 * @module
 */
import { findParts, h, type Item } from "../core/bind.ts";
import { SsElement } from "../core/element.ts";
import { getViewer } from "../core/viewer.ts";
import { type ConnectionState, poolRelay } from "./pool.ts";
import { readNewest } from "./reading.ts";
import {
  effectiveViewerRelays,
  homeRelaysOf,
  loadViewerRelays,
  nip65Relays,
  normalizeRelayUrl,
  onViewerRelays,
  pageProtocol,
  type RelayRow,
  relayRows,
  setViewerRelays,
  viewerList,
} from "./relays.ts";

/** Default markup of the element's own parts. */
export function relaysMarkup(doc: Document): Node {
  const fragment = doc.createDocumentFragment();
  fragment.append(
    h(
      doc,
      "div",
      { class: "ss-relays-add" },
      h(doc, "input", {
        type: "url",
        class: "ss-input",
        placeholder: "wss://relay.example.com/",
        "aria-label": "Relay address",
        "data-ss-part": "url",
      }),
      h(doc, "button", {
        type: "button",
        class: "ss-button",
        "data-ss-part": "add",
      }, "Add relay"),
    ),
    h(
      doc,
      "label",
      { class: "ss-relays-option" },
      h(doc, "input", { type: "checkbox", "data-ss-part": "home" }),
      " Also publish to this site's relays",
    ),
    h(
      doc,
      "label",
      { class: "ss-relays-option" },
      h(doc, "input", { type: "checkbox", "data-ss-part": "nip65" }),
      " Use my relay list",
    ),
  );
  return fragment;
}

/** Default markup of one relay item. */
export function relayMarkup(item: Item, doc: Document): Node {
  const box = (part: string, label: string) =>
    h(
      doc,
      "label",
      {},
      h(doc, "input", { type: "checkbox", "data-ss-part": part }),
      ` ${label}`,
    );
  return h(
    doc,
    "div",
    { class: "ss-relay", "data-ss-group": item.group },
    h(doc, "span", { class: "ss-relay-url" }, item.url ?? ""),
    h(doc, "span", { class: "ss-hint ss-relay-group" }, item.group ?? ""),
    h(doc, "span", { class: "ss-hint ss-relay-state" }, item.state ?? ""),
    box("read", "read"),
    box("write", "write"),
    h(doc, "button", {
      type: "button",
      class: "ss-button",
      "data-ss-part": "remove",
    }, "Remove"),
  );
}

/** The element; see the module documentation. */
export class SsRelays extends SsElement {
  static observedAttributes = ["relays", "node"];
  static override viewerDependent = true;

  #parts = new Map<string, HTMLElement>();
  #rows: RelayRow[] = [];
  #live = new Set<string>();
  #itemOf = new WeakMap<Node, Item>();

  protected override setup(): void {
    this.#parts = findParts(this, relaysMarkup);
    this.renderer.decorate = (node, item) => this.#itemOf.set(node, item);
    const add = () => {
      const input = this.#parts.get("url") as HTMLInputElement | undefined;
      const url = normalizeRelayUrl(input?.value ?? "") ??
        normalizeRelayUrl(`wss://${(input?.value ?? "").trim()}`);
      if (!url) {
        this.setState("error", "Not a relay address");
        this.renderer.renderItems(this.#items(), relayMarkup);
        this.#wireItems();
        return;
      }
      const settings = loadViewerRelays();
      if (!settings.read.includes(url)) settings.read.push(url);
      if (!settings.write.includes(url)) settings.write.push(url);
      if (input) input.value = "";
      setViewerRelays(settings);
    };
    this.#parts.get("add")?.addEventListener("click", (event) => {
      event.preventDefault();
      add();
    });
    this.#parts.get("url")?.addEventListener("keydown", (event) => {
      if ((event as KeyboardEvent).key === "Enter") {
        event.preventDefault();
        add();
      }
    });
    const toggle = (name: "home" | "nip65") => {
      const box = this.#parts.get(name) as HTMLInputElement | undefined;
      box?.addEventListener("change", () => {
        const settings = loadViewerRelays();
        settings[name] = !!box.checked;
        setViewerRelays(settings);
      });
    };
    toggle("home");
    toggle("nip65");
  }

  protected async load(isCurrent: () => boolean): Promise<void> {
    this.onCleanup(onViewerRelays(() => void this.refresh()));
    const settings = loadViewerRelays();
    const home = await homeRelaysOf(this);
    const pubkey = getViewer().pubkey;
    let list: { read: string[]; write: string[] } | undefined;
    if (settings.nip65 && pubkey) {
      list = nip65Relays(
        await viewerList(
          pubkey,
          home,
          settings,
          (author, relays) => readNewest(10002, author, relays),
        ),
      );
    }
    if (!isCurrent()) return;
    const homeBox = this.#parts.get("home") as HTMLInputElement | undefined;
    if (homeBox) homeBox.checked = settings.home;
    const nip65Box = this.#parts.get("nip65") as HTMLInputElement | undefined;
    if (nip65Box) {
      nip65Box.checked = settings.nip65;
      nip65Box.disabled = !pubkey;
    }
    this.#rows = relayRows(home, settings, list);
    const effective = effectiveViewerRelays(
      settings,
      list,
      home,
      pageProtocol(),
    );
    this.#live = new Set([...home, ...effective.read, ...effective.write]);
    for (const row of this.#rows) {
      if (!this.#live.has(row.url)) continue;
      const relay = poolRelay(row.url);
      this.onCleanup(relay.hold());
      this.onCleanup(relay.onState(() => {
        if (isCurrent()) this.#render();
      }));
    }
    this.#render();
  }

  #items(): Item[] {
    return this.#rows.map((row) => ({
      url: row.url,
      group: row.group,
      read: row.read ? "true" : undefined,
      write: row.write ? "true" : undefined,
      state: this.#live.has(row.url)
        ? poolRelay(row.url).state as ConnectionState
        : undefined,
    }));
  }

  #render(): void {
    this.showItems(this.#items(), relayMarkup);
    this.#wireItems();
  }

  /** Set up the parts inside the items. */
  #wireItems(): void {
    for (const node of this.renderer.insertedNodes()) {
      const item = this.#itemOf.get(node);
      if (!item?.url || node.nodeType !== 1) continue;
      const url = item.url;
      const manual = item.group === "manual";
      const element = node as Element;
      const parts = Array.from(element.querySelectorAll("[data-ss-part]"));
      if (element.hasAttribute("data-ss-part")) parts.unshift(element);
      for (const part of parts as HTMLInputElement[]) {
        const name = part.getAttribute("data-ss-part");
        if (name === "read" || name === "write") {
          part.checked = item[name] === "true";
          part.disabled = !manual;
          if (manual) {
            part.addEventListener("change", () => {
              const settings = loadViewerRelays();
              const list = settings[name].filter((u) => u !== url);
              if (part.checked) list.push(url);
              settings[name] = list;
              setViewerRelays(settings);
            });
          }
        } else if (name === "remove") {
          part.hidden = !manual;
          if (manual) {
            part.addEventListener("click", (event) => {
              event.preventDefault();
              const settings = loadViewerRelays();
              settings.read = settings.read.filter((u) => u !== url);
              settings.write = settings.write.filter((u) => u !== url);
              setViewerRelays(settings);
            });
          }
        }
      }
    }
  }
}
