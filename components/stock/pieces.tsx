"use client";

import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { stockFetch, type Piece, type PlanResponse, type StockSettings } from "@/components/stock/types";

type Kind = "count" | "produced" | "loss";
const ACTIONS: [Kind, string][] = [["count", "Tenho"], ["produced", "Imprimi"], ["loss", "Perdi"]];

function PieceRow({ piece, onSaved }: { piece: Piece; onSaved: () => void }) {
  const [quantity, setQuantity] = useState("");
  const [saving, setSaving] = useState(false);
  const missing = piece.ready !== null && piece.free < piece.target;

  async function save(kind: Kind) {
    const value = Number(quantity);
    if (quantity === "" || !Number.isInteger(value) || value < (kind === "count" ? 0 : 1)) return toast.error("Digite a quantidade.");
    setSaving(true);
    try {
      await stockFetch("movements", { method: "POST", body: { variant_id: piece.id, kind, quantity: value } });
      setQuantity("");
      toast.success("Estoque atualizado.");
      onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível salvar.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <li className="rounded-2xl border bg-card p-4">
      <div className="text-sm font-semibold leading-snug">{piece.name}</div>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>Prontas <b className="text-sm text-foreground">{piece.ready ?? "não contada"}</b></span>
        <span>Em pedidos <b className="text-sm text-foreground">{piece.open}</b></span>
        <span className={cn(missing && "text-amber-700 dark:text-amber-400")}>Manter livres <b className="text-sm">{piece.target || "sob demanda"}</b></span>
        <span>Vendeu {piece.sold30} em 30 dias</span>
        {piece.hours === null ? <span className="text-amber-700 dark:text-amber-400">Sem tempo de impressão</span> : null}
      </div>
      <div className="mt-3 flex gap-2">
        <Input aria-label={`Quantidade de ${piece.name}`} className="h-11 w-20 text-base" inputMode="numeric" placeholder="Qtd" value={quantity} onChange={(event) => setQuantity(event.target.value.replace(/\D/g, ""))} />
        {ACTIONS.map(([kind, label]) => <Button key={kind} type="button" variant="outline" className="h-11 flex-1 px-2 sm:flex-none sm:px-4" disabled={saving} onClick={() => void save(kind)}>{label}</Button>)}
      </div>
    </li>
  );
}

function SettingsForm({ settings, onSaved }: { settings: StockSettings; onSaved: () => void }) {
  const [draft, setDraft] = useState(() => ({
    printers: settings.printers.map((printer) => ({ name: printer.name, max_cm: String(printer.max_cm) })),
    day_start: String(settings.day_start), day_end: String(settings.day_end), cover_days: String(settings.cover_days),
  }));
  const [saving, setSaving] = useState(false);
  const setPrinter = (index: number, change: Partial<{ name: string; max_cm: string }>) =>
    setDraft({ ...draft, printers: draft.printers.map((printer, position) => (position === index ? { ...printer, ...change } : printer)) });

  async function save() {
    setSaving(true);
    try {
      await stockFetch("settings", { method: "PUT", body: {
        printers: draft.printers.map((printer) => ({ name: printer.name, max_cm: Number(printer.max_cm.replace(",", ".")) })),
        day_start: Number(draft.day_start), day_end: Number(draft.day_end), cover_days: Number(draft.cover_days),
      } });
      toast.success("Configuração salva.");
      onSaved();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível salvar.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <details className="rounded-2xl border bg-card p-4">
      <summary className="cursor-pointer text-sm font-semibold">Impressoras e horários</summary>
      <div className="mt-4 space-y-3 text-sm">
        {draft.printers.map((printer, index) => (
          <div key={index} className="flex items-end gap-2">
            <label className="flex-1 text-xs text-muted-foreground">Impressora<Input className="h-11 text-base" value={printer.name} onChange={(event) => setPrinter(index, { name: event.target.value })} /></label>
            <label className="w-24 text-xs text-muted-foreground">Peça até (cm)<Input className="h-11 text-base" inputMode="decimal" value={printer.max_cm} onChange={(event) => setPrinter(index, { max_cm: event.target.value })} /></label>
            {draft.printers.length > 1 ? <Button type="button" variant="outline" className="h-11" onClick={() => setDraft({ ...draft, printers: draft.printers.filter((_, position) => position !== index) })}>Tirar</Button> : null}
          </div>
        ))}
        <Button type="button" variant="outline" onClick={() => setDraft({ ...draft, printers: [...draft.printers, { name: "", max_cm: "22" }] })}>Adicionar impressora</Button>
        <div className="grid grid-cols-3 gap-2">
          {([["day_start", "Primeira troca (h)"], ["day_end", "Última troca (h)"], ["cover_days", "Cobrir (dias)"]] as const).map(([key, label]) => (
            <label key={key} className="text-xs text-muted-foreground">{label}<Input className="h-11 text-base" inputMode="numeric" value={draft[key]} onChange={(event) => setDraft({ ...draft, [key]: event.target.value.replace(/\D/g, "") })} /></label>
          ))}
        </div>
        <p className="text-xs text-muted-foreground">Uma impressão pode terminar de madrugada, mas a próxima só começa quando houver alguém para tirar a peça.</p>
        <Button type="button" disabled={saving} onClick={() => void save()}>{saving ? "Salvando..." : "Salvar"}</Button>
      </div>
    </details>
  );
}

export function Pieces({ plan, onSaved }: { plan: PlanResponse; onSaved: () => void }) {
  const [query, setQuery] = useState("");
  const text = query.trim().toLowerCase();
  const list = plan.pieces.filter((piece) => (text ? piece.name.toLowerCase().includes(text) : piece.sold60 || piece.open || piece.ready));
  return (
    <div className="space-y-4">
      <SettingsForm key={JSON.stringify(plan.settings)} settings={plan.settings} onSaved={onSaved} />
      <div>
        <Input className="h-11 text-base" placeholder="Buscar peça" value={query} onChange={(event) => setQuery(event.target.value)} />
        <p className="mt-2 text-xs text-muted-foreground">Conte também as peças já embaladas que ainda não saíram. O envio dá baixa sozinho.</p>
      </div>
      <ul className="grid gap-3 lg:grid-cols-2">{list.slice(0, 60).map((piece) => <PieceRow key={piece.id} piece={piece} onSaved={onSaved} />)}</ul>
      {list.length === 0 ? <p className="text-sm text-muted-foreground">Nenhuma peça encontrada.</p> : null}
    </div>
  );
}
