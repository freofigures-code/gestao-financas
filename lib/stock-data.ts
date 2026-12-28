import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";
import { isMissingTable } from "@/lib/order-status";
import { refreshOrdersIfStale } from "@/lib/shopee-sync";
import { DEFAULT_SETTINGS, buildPlan, type MovementInput, type OrderInput, type StockSettings } from "@/lib/stock-plan";

const PAGE = 1000;
const FRESH_MS = 5 * 60 * 1000;
export const SETUP_MESSAGE = "Falta criar as tabelas de estoque: execute a migration 007 no SQL Editor do Supabase.";

type PageResult = { data: unknown[] | null; error: { message: string; code?: string } | null };

export async function readAll<T>(query: (from: number, to: number) => PromiseLike<PageResult>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query(from, from + PAGE - 1);
    if (error) throw new Error(isMissingTable(error) ? SETUP_MESSAGE : error.message);
    rows.push(...((data ?? []) as T[]));
    if ((data ?? []).length < PAGE) return rows;
  }
}

export async function readStockSettings(supabase: SupabaseClient, userId: string) {
  const { data, error } = await supabase.from("stock_settings").select("*").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(isMissingTable(error) ? SETUP_MESSAGE : error.message);
  const settings: StockSettings = {
    printers: Array.isArray(data?.printers) && data.printers.length ? data.printers : DEFAULT_SETTINGS.printers,
    day_start: data?.day_start ?? DEFAULT_SETTINGS.day_start,
    day_end: data?.day_end ?? DEFAULT_SETTINGS.day_end,
    cover_days: data?.cover_days ?? DEFAULT_SETTINGS.cover_days,
  };
  return { settings, syncedAt: (data?.orders_synced_at as string | null) ?? null };
}

/** Busca pedidos novos na Shopee se a última leitura estiver velha. Uma falha vira aviso, não erro. */
async function ensureFreshOrders(userId: string, syncedAt: string | null, maxAgeMs: number) {
  try {
    return { syncedAt: await refreshOrdersIfStale(userId, maxAgeMs), warning: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "erro desconhecido";
    return { syncedAt, warning: `Não consegui atualizar os pedidos na Shopee (${detail}). Os dados podem estar desatualizados.` };
  }
}

type SaleRow = { order_sn: string; sold_at: string; status: string; sale_items: { variant_id: string; quantity: number }[] };
type StatusRow = { order_sn: string; status: string; ship_by: string | null; shipped_at: string | null };

export async function loadPlan(supabase: SupabaseClient, userId: string, options: { force?: boolean; refresh?: boolean } = {}) {
  const { settings, syncedAt } = await readStockSettings(supabase, userId);
  const fresh = options.refresh === false ? { syncedAt, warning: null } : await ensureFreshOrders(userId, syncedAt, options.force ? 0 : FRESH_MS);
  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const [variants, links, movements, sales, statuses] = await Promise.all([
    readAll<any>((from, to) => supabase.from("product_variants").select("id,name,print_time_hours,filament_grams,active,products!inner(name,active)").eq("user_id", userId).order("id").range(from, to)),
    readAll<{ variant_id: string; main_variant_id: string }>((from, to) => supabase.from("stock_links").select("variant_id,main_variant_id").eq("user_id", userId).order("variant_id").range(from, to)),
    readAll<MovementInput>((from, to) => supabase.from("stock_movements").select("variant_id,kind,quantity,created_at").eq("user_id", userId).order("created_at").order("id").range(from, to)),
    readAll<SaleRow>((from, to) => supabase.from("sales").select("order_sn,sold_at,status,sale_items(variant_id,quantity)").eq("user_id", userId).gte("sold_at", since).order("order_sn").range(from, to)),
    readAll<StatusRow>((from, to) => supabase.from("shopee_order_status").select("order_sn,status,ship_by,shipped_at").eq("user_id", userId).order("order_sn").range(from, to)),
  ]);

  const statusBySn = new Map(statuses.map((row) => [row.order_sn, row]));
  const orders: OrderInput[] = sales.map((sale) => {
    const status = statusBySn.get(sale.order_sn);
    return {
      sn: sale.order_sn,
      soldOn: sale.sold_at,
      paid: sale.status === "paid",
      status: status?.status ?? null,
      shipBy: status?.ship_by ?? null,
      shippedAt: status?.shipped_at ?? null,
      items: (sale.sale_items ?? []).map((item) => ({ variantId: item.variant_id, quantity: Number(item.quantity) })),
    };
  });

  const plan = buildPlan({
    variants: variants.map((variant) => {
      const product = Array.isArray(variant.products) ? variant.products[0] : variant.products;
      return {
        id: variant.id,
        name: `${product?.name ?? "Produto"} · ${variant.name}`,
        hours: variant.print_time_hours == null ? null : Number(variant.print_time_hours),
        grams: variant.filament_grams == null ? null : Number(variant.filament_grams),
      };
    }),
    links,
    movements,
    orders,
    settings,
    now: Date.now(),
  });
  const firstSale = sales.reduce<string | null>((min, sale) => (!min || sale.sold_at < min ? sale.sold_at : min), null);
  return { ...plan, settings, syncedAt: fresh.syncedAt, warning: fresh.warning, firstSale };
}

export type LoadedPlan = Awaited<ReturnType<typeof loadPlan>>;
