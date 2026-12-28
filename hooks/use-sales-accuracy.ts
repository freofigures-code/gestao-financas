"use client";

import { useEffect, useState } from "react";
import Decimal from "decimal.js";
import { createClient } from "@/lib/supabase/client";
import { monthStart, nextMonthStart } from "@/lib/date";
import { walletTotalsByOrder, type WalletRow } from "@/lib/shopee-finance";

export type SettlementKind = "real" | "forecast" | "estimate";

/** Real = pedido concluído; Previsto = cálculo da Shopee antes de concluir; Estimado = regra 20% + fixa. */
export function settlementKind(sale: { shopee_actual_net_total: unknown; shopee_reconciled_at: unknown }): SettlementKind {
  if (sale.shopee_actual_net_total == null) return "estimate";
  return sale.shopee_reconciled_at ? "real" : "forecast";
}

export async function loadWalletTotals(orderSns: string[]) {
  const supabase = createClient();
  const rows: WalletRow[] = [];
  for (let i = 0; i < orderSns.length; i += 100) {
    const { data, error } = await supabase
      .from("shopee_wallet_transactions")
      .select("order_sn,amount,money_flow,status")
      .in("order_sn", orderSns.slice(i, i + 100));
    if (error) throw new Error(error.message);
    rows.push(...((data ?? []) as WalletRow[]));
  }
  return walletTotalsByOrder(rows);
}

export type SalesAccuracy = {
  real: { count: number; net: string };
  forecast: { count: number; net: string };
  estimate: { count: number; net: string };
  checked: number;
  different: string[];
  missingCost: number;
};

export function useSalesAccuracy(month: string) {
  const [accuracy, setAccuracy] = useState<SalesAccuracy | null>(null);

  useEffect(() => {
    let alive = true;
    setAccuracy(null);
    (async () => {
      const { data, error } = await createClient()
        .from("sales")
        .select("order_sn,shopee_net_total,shopee_actual_net_total,shopee_reconciled_at,sale_items(filament_cost_unit)")
        .eq("status", "paid")
        .gte("sold_at", monthStart(month))
        .lt("sold_at", nextMonthStart(month));
      if (error) throw new Error(error.message);
      const sales = (data ?? []) as any[];
      const wallet = await loadWalletTotals(sales.map((sale) => sale.order_sn));

      const totals = {
        real: { count: 0, net: new Decimal(0) },
        forecast: { count: 0, net: new Decimal(0) },
        estimate: { count: 0, net: new Decimal(0) },
      };
      let checked = 0;
      let missingCost = 0;
      const different: string[] = [];
      for (const sale of sales) {
        const kind = settlementKind(sale);
        totals[kind].count += 1;
        totals[kind].net = totals[kind].net.plus(sale.shopee_net_total ?? 0);
        const received = wallet.get(sale.order_sn);
        if (kind === "real" && received) {
          if (received.eq(sale.shopee_net_total)) checked += 1;
          else different.push(sale.order_sn);
        }
        if ((sale.sale_items ?? []).some((item: any) => new Decimal(item.filament_cost_unit ?? 0).isZero())) missingCost += 1;
      }
      if (!alive) return;
      const pack = (entry: { count: number; net: Decimal }) => ({ count: entry.count, net: entry.net.toFixed(2) });
      setAccuracy({ real: pack(totals.real), forecast: pack(totals.forecast), estimate: pack(totals.estimate), checked, different, missingCost });
    })().catch((error) => console.error("Precisão das vendas:", error));
    return () => { alive = false; };
  }, [month]);

  return accuracy;
}
