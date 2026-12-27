import * as Popover from "@radix-ui/react-popover";
import { Search, X } from "lucide-react";
import { useId, useRef, useState } from "react";

export function SearchMultiSelect({
  label: fieldLabel,
  noun,
  testId,
  showIds = false,
  choices,
  value,
  onChange,
}: {
  label: string;
  noun: string;
  testId: string;
  showIds?: boolean;
  choices: { id: string; label: string }[];
  value: string[];
  onChange: (next: string[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const list = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const results = choices.filter(
    (a) =>
      !value.includes(a.id) &&
      `${a.label} ${a.id}`.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const current = results[index];
  function toggle(next: boolean) {
    setOpen(next);
    if (!next) {
      setQuery("");
      setIndex(0);
    }
  }
  function add(id: string) {
    onChange([...value, id]);
    setQuery("");
    setIndex(0);
    input.current?.focus();
    if (choices.every((c) => c.id === id || value.includes(c.id))) toggle(false);
  }
  return (
    <div>
      <Popover.Root open={open} onOpenChange={toggle}>
        <label htmlFor={`${list}-input`} className="mb-1 block text-sm">
          {fieldLabel}
        </label>
        <Popover.Anchor asChild>
          <div
            ref={field}
            className="flex min-h-11 flex-wrap items-center gap-1.5 rounded-md border border-control-border bg-surface px-2 py-1 focus-within:ring-2 focus-within:ring-focus"
          >
            {value.map((id) => {
              const label = choices.find((a) => a.id === id)?.label ?? id;
              return (
                <button
                  type="button"
                  key={id}
                  aria-label={`Remove ${label}`}
                  data-testid={`${testId}-remove-${id}`}
                  className="inline-flex min-h-11 max-w-full items-center gap-2 rounded-md bg-surface-high px-2 text-sm hover:bg-surface-highest md:min-h-7"
                  onClick={() => {
                    onChange(value.filter((v) => v !== id));
                    setIndex(0);
                    input.current?.focus();
                  }}
                >
                  <span className="truncate">{label}</span>
                  <X size={14} aria-hidden className="shrink-0 text-muted-foreground" />
                </button>
              );
            })}
            <div className="flex min-w-36 flex-1 items-center gap-2 px-1">
              <Search size={15} aria-hidden className="shrink-0 text-muted-foreground" />
              <input
                id={`${list}-input`}
                ref={input}
                data-testid={`${testId}-search`}
                autoComplete="off"
                placeholder={`Search ${noun}`}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={open}
                aria-controls={open ? list : undefined}
                aria-activedescendant={open && current ? `${list}-${index}` : undefined}
                className="h-11 w-full min-w-0 bg-transparent text-base outline-hidden placeholder:text-muted-foreground md:h-7 md:text-sm"
                value={query}
                onFocus={() => setOpen(true)}
                onClick={() => setOpen(true)}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setIndex(0);
                  setOpen(true);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Escape" && open) {
                    e.preventDefault();
                    e.stopPropagation();
                    toggle(false);
                  }
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (open && current) add(current.id);
                    else setOpen(true);
                  }
                  if (e.key === "Backspace" && !query && value.length) {
                    onChange(value.slice(0, -1));
                    setIndex(0);
                  }
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    setOpen(true);
                    if (!results.length) return;
                    const next = open
                      ? (index + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length
                      : 0;
                    setIndex(next);
                    document
                      .getElementById(`${list}-${next}`)
                      ?.scrollIntoView({ block: "nearest" });
                  }
                }}
              />
            </div>
          </div>
        </Popover.Anchor>
        <Popover.Portal>
          <Popover.Content
            align="start"
            sideOffset={4}
            collisionPadding={8}
            onOpenAutoFocus={(e) => e.preventDefault()}
            onCloseAutoFocus={(e) => e.preventDefault()}
            onInteractOutside={(e) => {
              if (field.current?.contains(e.target as Node)) e.preventDefault();
            }}
            className="z-50 w-[var(--radix-popover-trigger-width)] rounded-md border border-border bg-surface p-1 text-sm shadow-lg"
          >
            <div
              id={list}
              role="listbox"
              aria-label={`Available ${noun}`}
              className="max-h-[min(15rem,var(--radix-popover-content-available-height))] overflow-auto"
            >
              {results.map((a, i) => (
                <button
                  type="button"
                  role="option"
                  key={a.id}
                  aria-selected={i === index}
                  id={`${list}-${i}`}
                  data-testid={`${testId}-${a.id}`}
                  tabIndex={-1}
                  className="flex min-h-11 w-full items-center justify-between gap-2 rounded px-2 text-left hover:bg-surface-high aria-selected:bg-surface-high md:min-h-9"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => add(a.id)}
                >
                  <span className="truncate">{a.label}</span>
                  {showIds && (
                    <span className="truncate text-xs text-muted-foreground">{a.id}</span>
                  )}
                </button>
              ))}
            </div>
            {!results.length && (
              <div role="status" className="p-2 text-muted-foreground">
                {query ? `No matching ${noun}` : `No more ${noun}`}
              </div>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
