import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { SettingsError, getSection, putSection, type FieldError, type SectionView } from "./api";

/**
 * Building blocks of the Settings forms. They carry no layout decisions
 * beyond their class names (settings.css), so a restyle touches the CSS and
 * these few components, not the sections.
 */

import { markDirty } from "./settingsModel";
import { RestartButton } from "./Restart";

export type Toast = (text: string, kind: "ok" | "err") => void;

export interface SectionProps {
  onToast: Toast;
  /** Called after a successful save or change, so whoever shows this section can refresh what depends on it. */
  onChanged?: () => void;
  /** Shown inside the setup wizard: no page heading, only what the step needs. */
  embedded?: boolean;
}

/** The message for a field: an error at exactly this path, or at a path under it. */
export function errorAt(errors: FieldError[], path: string): string | undefined {
  const hit = errors.find((e) => e.path === path) ?? errors.find((e) => e.path.startsWith(`${path}.`) || e.path.startsWith(`${path}[`));
  return hit ? (hit.path === path ? hit.message : `${hit.path.slice(path.length).replace(/^\./, "")}: ${hit.message}`) : undefined;
}

export function Field({ label, hint, error, children, wide }: { label: string; hint?: ReactNode; error?: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={`st-field${wide ? " st-field-wide" : ""}${error ? " is-error" : ""}`}>
      <span className="st-label">{label}</span>
      {children}
      {error ? <span className="st-error" role="alert">{error}</span> : hint ? <span className="st-hint">{hint}</span> : null}
    </label>
  );
}

export function Text({ value, onChange, placeholder, mono, disabled, type }: { value: string | undefined; onChange: (v: string) => void; placeholder?: string; mono?: boolean; disabled?: boolean; type?: string }) {
  return <input className={`input st-input${mono ? " st-mono" : ""}`} type={type ?? "text"} value={value ?? ""} placeholder={placeholder} disabled={disabled} onChange={(e) => onChange(e.target.value)} spellCheck={false} />;
}

export function Check({ checked, onChange, children, disabled }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode; disabled?: boolean }) {
  return (
    <label className="st-check">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>{children}</span>
    </label>
  );
}

/** A titled block of a section. */
export function Group({ title, hint, children, actions }: { title: string; hint?: ReactNode; children: ReactNode; actions?: ReactNode }) {
  return (
    <section className="st-group">
      <header className="st-group-head">
        <div>
          <h3 className="st-group-title">{title}</h3>
          {hint && <p className="st-group-hint">{hint}</p>}
        </div>
        {actions && <div className="st-group-actions">{actions}</div>}
      </header>
      <div className="st-group-body">{children}</div>
    </section>
  );
}

/** Where a value is stored, as a small tag. */
export function LayerTag({ layer }: { layer?: string }) {
  if (!layer) return null;
  const text = layer === "local" ? "this machine" : layer === "split" ? "shared · paths on this machine" : "shared profile";
  const title = layer === "local" ? "Stored in the local file of this machine (never committed)" : layer === "split" ? "Stored in the shared profile; checkout paths stay in this machine's local file" : "Stored in the committable profile";
  return (
    <span className="st-layer" title={title}>
      {text}
    </span>
  );
}

/** Rows of key → value, for headers, environment variables and the like. */
export function KeyValues({ value, onChange, keyLabel, valueLabel, keyPlaceholder, valuePlaceholder, addLabel }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void; keyLabel: string; valueLabel: string; keyPlaceholder?: string; valuePlaceholder?: string; addLabel?: string }) {
  // Rows are kept as a list while editing, so a key can be typed without two rows collapsing into one.
  const [rows, setRows] = useState<Array<[string, string]>>(() => Object.entries(value));
  const signature = JSON.stringify(value);
  useEffect(() => {
    setRows((cur) => (JSON.stringify(Object.fromEntries(cur.filter(([k]) => k))) === signature ? cur : Object.entries(JSON.parse(signature) as Record<string, string>)));
  }, [signature]);
  const push = (next: Array<[string, string]>) => {
    setRows(next);
    onChange(Object.fromEntries(next.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v])));
  };
  return (
    <div className="st-kv">
      {rows.map(([k, v], i) => (
        <div className="st-kv-row" key={i}>
          <input className="input st-input st-mono" aria-label={keyLabel} placeholder={keyPlaceholder ?? keyLabel} value={k} spellCheck={false} onChange={(e) => push(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))} />
          <input className="input st-input st-mono" aria-label={valueLabel} placeholder={valuePlaceholder ?? valueLabel} value={v} spellCheck={false} onChange={(e) => push(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))} />
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => push(rows.filter((_, j) => j !== i))} aria-label={`Remove ${k || "row"}`}>
            Remove
          </button>
        </div>
      ))}
      <button type="button" className="btn btn-ghost btn-sm st-add" onClick={() => setRows([...rows, ["", ""]])}>
        {addLabel ?? "Add"}
      </button>
    </div>
  );
}

/** Problems of a save that have no field of their own (or all of them, as a list), warnings, and the restart notice. */
export function Notices({ errors, warnings, restart, message }: { errors?: FieldError[]; warnings?: string[]; restart?: string[]; message?: string | null }) {
  return (
    <>
      {message && (
        <div className="banner banner-error st-notice" role="alert">
          <strong>{message}</strong>
          {errors && errors.length > 0 && (
            <ul className="st-list">
              {errors.map((e, i) => (
                <li key={i}>
                  {e.path && <code>{e.path}</code>} {e.message}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {warnings && warnings.length > 0 && (
        <div className="banner banner-warn st-notice">
          <ul className="st-list">
            {warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}
      {restart && restart.length > 0 && <RestartNotice paths={restart} />}
    </>
  );
}

export function RestartNotice({ paths }: { paths: string[] }) {
  if (!paths.length) return null;
  return (
    <div className="banner banner-warn st-notice st-restart" role="status">
      <strong>Restart needed.</strong> Saved, but the running server still uses the earlier value of {paths.map((p, i) => <code key={p}>{i ? ", " : ""}{p}</code>)}. Restart the swarm to apply.
      <div className="st-restart-row">
        <RestartButton label="Restart Now" />
      </div>
    </div>
  );
}

export function SaveBar({ dirty, busy, onSave, onReset, label }: { dirty: boolean; busy: boolean; onSave: () => void; onReset: () => void; label?: string }) {
  return (
    <div className="st-savebar">
      <button type="button" className="btn btn-primary" disabled={!dirty || busy} onClick={onSave}>
        {busy ? "Saving…" : label ?? "Save"}
      </button>
      <button type="button" className="btn btn-ghost" disabled={!dirty || busy} onClick={onReset}>
        Discard Changes
      </button>
      {dirty && <span className="st-dirty">Unsaved changes</span>}
    </div>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A dialog in the existing modal style. It takes the keyboard as it opens
 * (the first field, else the first button — the one that changes nothing),
 * keeps Tab inside itself, closes on Escape wherever the focus is, and gives
 * the focus back to where it was when it closes.
 */
export function Dialog({ title, children, onClose, actions, wide }: { title: string; children: ReactNode; onClose: () => void; actions: ReactNode; wide?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const el = box.current;
    const before = document.activeElement as HTMLElement | null;
    const stops = (): HTMLElement[] => (el ? [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null || x === document.activeElement) : []);
    (el?.querySelector<HTMLElement>("input:not([disabled]), select:not([disabled]), textarea:not([disabled])") ?? stops()[0] ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // The dialog's alone: what is behind it (a panel that closes on Escape) does not hear it.
        e.preventDefault();
        e.stopPropagation();
        close.current();
        return;
      }
      if (e.key !== "Tab" || !el) return;
      const all = stops();
      const at = all.indexOf(document.activeElement as HTMLElement);
      if (!all.length) {
        e.preventDefault();
        el.focus();
      } else if (at < 0 || (!e.shiftKey && at === all.length - 1) || (e.shiftKey && at === 0)) {
        e.preventDefault();
        all[e.shiftKey ? all.length - 1 : 0].focus();
      }
    };
    // The focus is not let out by the pointer either (a click on what is behind lands on the overlay, which closes).
    const onFocus = (e: FocusEvent) => {
      if (el && e.target instanceof Node && !el.contains(e.target)) (stops()[0] ?? el).focus();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus);
      // Back to where the keyboard was — unless that is gone, or the page has put the focus somewhere since.
      const now = document.activeElement;
      if (before && before.isConnected && (!now || now === document.body || el?.contains(now))) before.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className={`modal${wide ? " st-modal-wide" : ""}`} ref={box} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onClick={(e) => e.stopPropagation()}>
        <h2 className="modal-title">{title}</h2>
        {children}
        <div className="modal-actions">{actions}</div>
      </div>
    </div>
  );
}

/**
 * The id of a stage, as a field. What is typed is the field's own until it is
 * left or Enter is pressed: only then is the stage renamed — as a whole, so
 * what points at it follows (workflowModel.ts, renameProblem). An id that
 * cannot be given (none, another stage's) stays in the field with the reason
 * and changes nothing; Escape puts the stage's id back.
 */
export function StageIdField({ value, label, problem, onCommit, disabled }: { value: string; label: string; problem(id: string): string | null; onCommit(id: string): void; disabled?: boolean }) {
  const [text, setText] = useState(value);
  const [touched, setTouched] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // The stage's id changed from outside (undo, a template, the other view): the field follows.
  useEffect(() => {
    setText(value);
    setTouched(false);
  }, [value]);
  const id = text.trim();
  const why = touched && id !== value ? problem(id) : null;
  const commit = () => {
    if (id === value) {
      setText(value);
      setTouched(false);
    } else if (!problem(id)) onCommit(id);
    else setTouched(true);
  };
  // Escape is the field's own while it holds something that is not applied: heard on the field itself, before a panel round it that closes on Escape.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    const h = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || el.value.trim() === value) return;
      e.preventDefault();
      e.stopPropagation();
      setText(value);
      setTouched(false);
    };
    el.addEventListener("keydown", h);
    return () => el.removeEventListener("keydown", h);
  }, [value]);
  const hintId = `${useId()}-why`;
  return (
    <>
      <input
        ref={input}
        className={`input st-input st-mono${why ? " is-invalid" : ""}`}
        aria-label={label}
        aria-invalid={why ? true : undefined}
        aria-describedby={why ? hintId : undefined}
        value={text}
        spellCheck={false}
        disabled={disabled}
        onChange={(e) => {
          setText(e.target.value);
          setTouched(true);
        }}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          }
        }}
      />
      {why ? (
        <span className="st-error st-id-why" id={hintId} role="alert">
          {why} Nothing is changed until the id is one the stage can have.
        </span>
      ) : (
        touched && id !== value && <span className="st-hint st-id-why">Applied when you leave the field, or with Enter.</span>
      )}
    </>
  );
}

/**
 * Confirmation of a command the server will execute: the exact argv, one
 * argument per line, and a box that has to be ticked.
 */
export function ConfirmCommand({ what, commands, onConfirm, onCancel, busy }: { what: string; commands: Array<{ id?: string; argv: string[]; env: string[] }>; onConfirm: () => void; onCancel: () => void; busy?: boolean }) {
  const [agreed, setAgreed] = useState(false);
  return (
    <Dialog
      title="Run A Command On This Machine?"
      wide
      onClose={onCancel}
      actions={
        <>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn btn-danger-solid" disabled={!agreed || busy} onClick={onConfirm}>
            {busy ? "Working…" : "Confirm And Continue"}
          </button>
        </>
      }
    >
      <p className="modal-sub">
        {what} A connector of this kind is a program the swarm server starts on this machine, with your user's rights, every time an agent run needs it. It is started directly, without a shell, exactly as written below.
      </p>
      {commands.map((c, i) => (
        <div className="st-argv" key={c.id ?? i}>
          {c.id && <div className="st-argv-id">{c.id}</div>}
          <ol className="st-argv-list">
            {c.argv.map((a, j) => (
              <li key={j}>
                <span className="st-argv-n">{j === 0 ? "program" : `arg ${j}`}</span>
                <code>{a === "" ? "(empty)" : a}</code>
              </li>
            ))}
          </ol>
          {c.env.length > 0 && <p className="st-hint">Environment it is given: {c.env.map((e) => <code key={e}>{e} </code>)}</p>}
        </div>
      ))}
      <Check checked={agreed} onChange={setAgreed}>
        I have read the command {commands.length === 1 ? "line" : "lines"} above and want this machine to run {commands.length === 1 ? "it" : "them"}.
      </Check>
    </Dialog>
  );
}

export interface SectionForm<V, M> {
  /** null until loaded. */
  view: SectionView<V, M> | null;
  draft: V | null;
  set: (patch: Partial<V>) => void;
  /** Edit the draft in place (a deep copy is handed to `fn`). */
  edit: (fn: (draft: V) => void) => void;
  dirty: boolean;
  busy: boolean;
  loadError: string | null;
  errors: FieldError[];
  message: string | null;
  /** The form was changed after a save was refused: `message` is about what it held then. */
  editedSinceRefusal: boolean;
  warnings: string[];
  restart: string[];
  /** Save the draft, or `value` in its place. */
  save: (value?: V) => Promise<boolean>;
  reset: () => void;
  reload: () => void;
  err: (path: string) => string | undefined;
}

/** One Settings section as a form: load, edit a draft, save, show the server's field errors. */
export function useSectionForm<V extends object, M = Record<string, unknown>>(id: string, onToast: Toast, onChanged?: () => void): SectionForm<V, M> {
  const [view, setView] = useState<SectionView<V, M> | null>(null);
  const [draft, setDraft] = useState<V | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  /** The form as it was when a save was refused (JSON): the refusal is about that, not about what was typed since. */
  const [refused, setRefused] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [restart, setRestart] = useState<string[]>([]);

  const reload = useCallback(() => {
    getSection<V, M>(id)
      .then((v) => {
        setView(v);
        setDraft(structuredClone(v.value));
        setRestart(v.restartNeeded);
        setLoadError(null);
        setErrors([]);
        setMessage(null);
        setRefused(null);
      })
      .catch((e) => setLoadError((e as Error).message));
  }, [id]);
  useEffect(reload, [reload]);

  const dirty = useMemo(() => !!view && !!draft && JSON.stringify(view.value) !== JSON.stringify(draft), [view, draft]);
  const set = useCallback((patch: Partial<V>) => setDraft((d) => (d ? { ...d, ...patch } : d)), []);
  const edit = useCallback((fn: (draft: V) => void) => {
    setDraft((d) => {
      if (!d) return d;
      const next = structuredClone(d);
      fn(next);
      return next;
    });
  }, []);
  const reset = useCallback(() => {
    if (view) setDraft(structuredClone(view.value));
    setErrors([]);
    setMessage(null);
    setRefused(null);
  }, [view]);

  const save = useCallback(async (override?: V): Promise<boolean> => {
    const value = override ?? draft;
    if (!value) return false;
    setBusy(true);
    try {
      const res = await putSection<V, M>(id, value);
      setView(res.section);
      setDraft(structuredClone(res.section.value));
      setErrors([]);
      setMessage(null);
      setRefused(null);
      setWarnings(res.warnings);
      setRestart(res.restartNeeded);
      onToast(res.changed.length ? "Saved" : "Nothing changed", "ok");
      onChanged?.();
      return true;
    } catch (e) {
      const err = e as SettingsError;
      setErrors(err.errors ?? []);
      setMessage(err.message);
      setRefused(JSON.stringify(value));
      return false;
    } finally {
      setBusy(false);
    }
  }, [draft, id, onToast, onChanged]);

  // The Settings page marks the section in its navigation and asks before a move away discards the changes.
  useEffect(() => {
    markDirty(id, dirty);
    return () => markDirty(id, false);
  }, [id, dirty]);

  const err = useCallback((path: string) => errorAt(errors, path), [errors]);
  const editedSinceRefusal = useMemo(() => refused !== null && !!draft && JSON.stringify(draft) !== refused, [refused, draft]);
  return { view, draft, set, edit, dirty, busy, loadError, errors, message, editedSinceRefusal, warnings, restart, save, reset, reload, err };
}

/** Loading and load-failure states shared by the sections. */
export function SectionState({ form, children }: { form: { view: unknown; loadError: string | null }; children: ReactNode }) {
  if (form.loadError) return <div className="banner banner-error">Could not load these settings: {form.loadError}</div>;
  if (!form.view)
    return (
      <p className="faint">
        <span className="spinner" /> Loading…
      </p>
    );
  return <>{children}</>;
}

/** Split and join a comma- or newline-separated list field. */
export const toList = (text: string): string[] => text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
export const fromList = (list: string[] | undefined): string => (list ?? []).join(", ");
