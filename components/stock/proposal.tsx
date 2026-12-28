"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { resolveRows, type Row } from "@/lib/stock-proposal";
import { cn } from "@/lib/utils";

/** Cartão de confirmação: quando o nome serve para mais de um anúncio, ele toca no certo. */
export function Proposal({ rows, busy, onDecide }: { rows?: Row[]; busy: boolean; onDecide: (apply: boolean, choices?: number[]) => void }) {
  const [choices, setChoices] = useState<number[]>(() => (rows ?? []).map(() => 0));
  const hidden = rows ? resolveRows(rows, choices).hidden : [];
  const orders = (rows ?? []).filter((row, index) => row.source === "order" && !hidden[index]);

  return (
    <div className="mt-2 space-y-3 rounded-2xl border bg-background p-3">
      {(rows ?? []).map((row, index) => row.source === "item" ? (
        <fieldset key={index} className="min-w-0 space-y-2">
          <legend className="text-sm font-semibold">{row.options.length > 1 ? `“${row.term}”: qual anúncio é?` : row.term}</legend>
          {row.options.map((option, position) => {
            const selected = choices[index] === position;
            return (
              <label key={option.variant_id} className={cn("flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border px-3 py-2", selected && "border-indigo-600 bg-indigo-600/5")}>
                <input type="radio" name={`peca-${index}`} className={cn("mt-1 h-4 w-4 shrink-0 accent-indigo-600", row.options.length === 1 && "hidden")} checked={selected} disabled={busy}
                  onChange={() => setChoices((current) => current.map((value, entry) => entry === index ? position : value))} />
                <span className="min-w-0 flex-1 text-sm">
                  <span className="block font-medium">{option.label}</span>
                  <span className="block truncate text-xs text-muted-foreground" title={option.listing}>{option.sold60 ? `${option.sold60} vendida${option.sold60 === 1 ? "" : "s"} em 60 dias` : "Sem venda em 60 dias"} · {option.listing}</span>
                  {selected ? <span className="block font-medium text-indigo-600">{option.result.charAt(0).toUpperCase() + option.result.slice(1)}</span> : null}
                </span>
              </label>
            );
          })}
        </fieldset>
      ) : null)}
      {orders.length ? (
        <div>
          <p className="text-sm font-semibold">Peças dos pedidos</p>
          <ul className="mt-1 space-y-1 text-sm">{orders.map((row) => <li key={row.options[0].variant_id} className="flex justify-between gap-3"><span className="min-w-0">{row.options[0].label}</span><span className="shrink-0 text-muted-foreground">{row.options[0].quantity} pronta{row.options[0].quantity === 1 ? "" : "s"}</span></li>)}</ul>
        </div>
      ) : null}
      <div className="flex gap-2">
        <Button type="button" className="h-11 flex-1" disabled={busy} onClick={() => onDecide(true, rows ? choices : undefined)}>Confirmar</Button>
        <Button type="button" variant="outline" className="h-11" disabled={busy} onClick={() => onDecide(false)}>Cancelar</Button>
      </div>
    </div>
  );
}
