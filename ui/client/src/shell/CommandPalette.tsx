import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { groupCommands, searchCommands, type Command } from "./search";

interface Props {
  commands: Command[];
  onRun: (c: Command) => void;
  onClose: () => void;
  /** For tests: the query to start with. */
  initialQuery?: string;
}

/**
 * The command palette (Ctrl/Cmd-K): type to find a run, a work item, a
 * settings section or a screen; arrows move, Enter goes, Escape closes.
 * A dialog holding a combobox whose list is a listbox, the focus staying in
 * the input (aria-activedescendant names the option that Enter would run).
 */
export function CommandPalette({ commands, onRun, onClose, initialQuery = "" }: Props) {
  const [query, setQuery] = useState(initialQuery);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => groupCommands(searchCommands(commands, query)), [commands, query]);
  /** The options in the order they are drawn. */
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const active = flat[Math.min(index, flat.length - 1)];

  // Focus goes to the input, and back to where it was when the palette closes.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    input.current?.focus();
    return () => before?.focus?.();
  }, []);
  useEffect(() => {
    if (active) list.current?.querySelector(`[id="${optionId(active)}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const key = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex((i) => (flat.length ? (Math.min(i, flat.length - 1) + 1) % flat.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex((i) => (flat.length ? (Math.min(i, flat.length - 1) - 1 + flat.length) % flat.length : 0));
    } else if (e.key === "Home") {
      e.preventDefault();
      setIndex(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setIndex(Math.max(0, flat.length - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (active) onRun(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "Tab") {
      // The dialog has one stop: focus stays in it.
      e.preventDefault();
    }
  };

  return (
    <div className="cmdk-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cmdk" role="dialog" aria-modal="true" aria-label="Jump to" onKeyDown={key}>
        <input
          ref={input}
          className="cmdk-input"
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="cmdk-list"
          aria-autocomplete="list"
          aria-activedescendant={active ? optionId(active) : undefined}
          aria-label="Search runs, work items, settings and screens"
          placeholder="Search runs, work items, settings…"
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setIndex(0);
          }}
        />
        <div className="cmdk-list" id="cmdk-list" role="listbox" aria-label="Results" ref={list}>
          {flat.length === 0 && (
            <p className="cmdk-empty" role="status">
              Nothing matches “{query}”.
            </p>
          )}
          {groups.map((g) => (
            <div key={g.group} role="group" aria-label={g.group} className="cmdk-group">
              <div className="cmdk-group-title" aria-hidden="true">
                {g.group}
              </div>
              {g.items.map((c) => (
                <div
                  key={c.id}
                  id={optionId(c)}
                  role="option"
                  aria-selected={c === active}
                  className={`cmdk-item${c === active ? " is-active" : ""}`}
                  onMouseMove={() => setIndex(flat.indexOf(c))}
                  onClick={() => onRun(c)}
                >
                  <span className="cmdk-title">{c.title}</span>
                  {c.subtitle && <span className="cmdk-sub">{c.subtitle}</span>}
                </div>
              ))}
            </div>
          ))}
        </div>
        <div className="cmdk-foot" aria-hidden="true">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> move
          </span>
          <span>
            <kbd>Enter</kbd> open
          </span>
          <span>
            <kbd>Esc</kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}

const optionId = (c: Command): string => `cmdk-opt-${c.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
