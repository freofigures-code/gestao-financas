"use client";

import { cn } from "@/lib/utils";

export function BankToggle({ enabled, saving, onToggle }: { enabled: boolean | null; saving: boolean; onToggle: () => void }) {
  const on = enabled === true;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      disabled={enabled === null || saving}
      onClick={onToggle}
      className="inline-flex min-h-11 items-center gap-3 rounded-xl border bg-card px-4 py-2 text-sm font-medium shadow-sm transition-colors hover:bg-muted disabled:opacity-60"
    >
      <span className={cn("relative h-6 w-11 shrink-0 rounded-full transition-colors", on ? "bg-emerald-500" : "bg-slate-400")}>
        <span className={cn("absolute left-0.5 top-0.5 h-5 w-5 rounded-full bg-white shadow transition-transform", on && "translate-x-5")} />
      </span>
      {enabled === null ? "Banco" : on ? "Banco ativado" : "Banco desativado"}
    </button>
  );
}
