/**
 * Small pieces shared by the owner's settings forms of discussions and of the
 * community (docs/SITES.md, 2.16 "In the web client"): the note on a setting
 * locked by the environment, a field's error, a list of text rows, and a
 * choice between `off` and `moderated`.
 *
 * @module
 */
import { Lock, Plus, X } from "lucide-preact";
import type { ComponentChildren } from "preact";
import type { Lane } from "../lib/api.ts";
import { Button, IconButton } from "./Button.tsx";

/** "set by the environment", shown next to a locked setting. */
export function LockedNote({ locked }: { locked: boolean }) {
  if (!locked) return null;
  return (
    <span class="settings-lock">
      <Lock size={13} aria-hidden="true" /> set by the environment
    </span>
  );
}

/** The error of the setting `path`, if any. */
export function FieldError(
  { path, errors }: { path: string; errors: Record<string, string> },
) {
  if (!errors[path]) return null;
  return (
    <p class="form-error" role="alert" id={`error-${path}`}>
      {errors[path]}
    </p>
  );
}

/** Props of {@link ListInput}. */
export interface ListInputProps {
  /** Dotted setting path; the first row gets the id `field-<path>`. */
  path: string;
  rows: string[];
  onChange: (rows: string[]) => void;
  disabled?: boolean;
  placeholder?: string;
  /** Accessible name of a row, given its 1-based number. */
  rowLabel: (n: number) => string;
  addLabel: string;
  /** Shown after a row, e.g. the name of the person a key belongs to. */
  after?: (row: string) => ComponentChildren;
}

/** Text rows that can be added and removed, like the bootstrap relays. */
export function ListInput(props: ListInputProps) {
  const { path, rows, onChange, disabled } = props;
  return (
    <>
      {rows.map((row, index) => (
        <div class="settings-list__row" key={index}>
          <input
            id={index === 0 ? `field-${path}` : undefined}
            class="field__input mono"
            type="text"
            spellcheck={false}
            autoComplete="off"
            placeholder={props.placeholder}
            aria-label={props.rowLabel(index + 1)}
            value={row}
            disabled={disabled}
            onInput={(e) => {
              const next = [...rows];
              next[index] = (e.target as HTMLInputElement).value;
              onChange(next);
            }}
          />
          {props.after?.(row)}
          {!disabled && (
            <IconButton
              label={`Remove ${props.rowLabel(index + 1).toLowerCase()}`}
              icon={<X size={18} />}
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
            />
          )}
        </div>
      ))}
      {!disabled && (
        <div>
          <Button
            size="sm"
            variant="secondary"
            icon={<Plus size={15} />}
            onClick={() => onChange([...rows, ""])}
          >
            {props.addLabel}
          </Button>
        </div>
      )}
    </>
  );
}

/** Props of {@link LaneChoice}. */
export interface LaneChoiceProps {
  /** Dotted setting path, also the radio group's name. */
  path: string;
  legend: string;
  value: Lane;
  onChange: (value: Lane) => void;
  locked: boolean;
  /** What each choice means, in plain words. */
  text: Record<Lane, { title: string; text: string }>;
}

/** Radio buttons for a lane: `off` or `moderated`. */
export function LaneChoice(props: LaneChoiceProps) {
  return (
    <fieldset class="settings-radios">
      <legend class="field__label">
        {props.legend} <LockedNote locked={props.locked} />
      </legend>
      {(["off", "moderated"] as const).map((value) => (
        <label class="settings-radio" key={value}>
          <input
            type="radio"
            name={props.path}
            value={value}
            checked={props.value === value}
            disabled={props.locked}
            onChange={() =>
              props.onChange(value)}
          />
          <span>
            <strong>{props.text[value].title}</strong>
            <small class="muted">{props.text[value].text}</small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

/** The message of a failed save, in plain words, and the setting it names. */
export function describeSaveError(
  error: unknown,
  settingOf: (error: unknown) => string | undefined,
): { path?: string; message: string } {
  const message = error instanceof Error ? error.message : String(error);
  const path = settingOf(error);
  if (path) {
    return {
      path,
      message: message.replace(/^Invalid setting [\w.]+ .*?: /, ""),
    };
  }
  const status = (error as { status?: number }).status;
  if (status === 401) return { message: "Sign in with your key to save." };
  if (status === 403) {
    return { message: "Only the owner of this node can change its settings." };
  }
  return { message };
}
