"use client";

import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { StockChat } from "@/components/stock/chat";
import { Pieces } from "@/components/stock/pieces";
import { Production } from "@/components/stock/production";
import { stockFetch, when, type PlanResponse } from "@/components/stock/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const TABS = [["producao", "Imprimir"], ["estoque", "Estoque"], ["chat", "Perguntar à IA"]] as const;
type Tab = (typeof TABS)[number][0];

export default function EstoquePage() {
  const [tab, setTab] = useState<Tab>("producao");
  const [plan, setPlan] = useState<PlanResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (force = false) => {
    setLoading(true);
    try {
      setPlan(await stockFetch<PlanResponse>(force ? "plan?atualizar=1" : "plan"));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Falha ao carregar.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold">Estoque e Produção</h1>
          <p className="text-sm text-muted-foreground">{plan?.syncedAt ? `Pedidos lidos na Shopee: ${when(plan.syncedAt)}` : "Lendo os pedidos na Shopee..."}</p>
        </div>
        <Button type="button" variant="outline" className="h-11 gap-2" disabled={loading} onClick={() => void load(true)}>
          <RefreshCw size={16} className={cn(loading && "animate-spin")} /> {loading ? "Atualizando..." : "Atualizar pedidos"}
        </Button>
      </div>

      {error ? <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">{error}</div> : null}
      {plan?.warning ? <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-4 text-sm">{plan.warning}</div> : null}

      <div role="tablist" className="grid grid-cols-3 gap-1 rounded-xl bg-muted p-1">
        {TABS.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)} className={cn("min-h-11 rounded-lg px-2 text-sm font-medium", tab === id ? "bg-background shadow-sm" : "text-muted-foreground")}>{label}</button>
        ))}
      </div>

      {tab === "chat" ? <StockChat onChanged={() => void load()} />
        : !plan ? (loading ? <div className="h-72 animate-pulse rounded-2xl bg-muted" /> : null)
        : tab === "producao" ? <Production plan={plan} />
        : <Pieces plan={plan} onSaved={() => void load()} />}
    </div>
  );
}
