import type { SupabaseClient } from "@supabase/supabase-js";

export type ShopeeOrderStatusSource = {
  order_sn?: string;
  order_status?: string;
  create_time?: number;
  update_time?: number;
  pay_time?: number;
  ship_by_date?: number;
  pickup_done_time?: number;
};

const SHIPPED = new Set(["SHIPPED", "TO_CONFIRM_RECEIVE", "COMPLETED", "TO_RETURN"]);

const iso = (value: unknown) => {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null;
};

/** Momento em que o pacote saiu. Sem a coleta registrada, usa a melhor aproximação que a Shopee oferece. */
export function shippedAt(order: ShopeeOrderStatusSource) {
  const status = String(order.order_status ?? "").toUpperCase();
  if (!SHIPPED.has(status)) return null;
  const picked = iso(order.pickup_done_time);
  if (picked) return picked;
  // Só em SHIPPED a última atualização é o próprio envio; depois ela passa a ser a entrega.
  return status === "SHIPPED" ? iso(order.update_time) : iso(order.ship_by_date) ?? iso(order.pay_time) ?? iso(order.create_time);
}

/** A tabela é criada pela migration 007. Sem ela, a parte financeira continua funcionando normalmente. */
export function isMissingTable(error: { code?: string } | null | undefined) {
  return error?.code === "42P01" || error?.code === "PGRST205";
}

export async function saveOrderStatuses(admin: SupabaseClient, userId: string, orders: ShopeeOrderStatusSource[]) {
  const sns = orders.map((order) => String(order.order_sn ?? "").trim()).filter(Boolean);
  if (sns.length === 0) return;
  const { data: previous, error: readError } = await admin
    .from("shopee_order_status")
    .select("order_sn,shipped_at")
    .eq("user_id", userId)
    .in("order_sn", sns);
  if (isMissingTable(readError)) return;
  if (readError) throw new Error(`[prazo dos pedidos] ${readError.message}`);
  const known = new Map((previous ?? []).map((row) => [row.order_sn as string, row.shipped_at as string | null]));

  const { error } = await admin.from("shopee_order_status").upsert(
    orders.filter((order) => order.order_sn && order.order_status).map((order) => ({
      user_id: userId,
      order_sn: String(order.order_sn).trim(),
      status: String(order.order_status).trim().toUpperCase(),
      ship_by: iso(order.ship_by_date),
      paid_at: iso(order.pay_time) ?? iso(order.create_time),
      shipped_at: iso(order.pickup_done_time) ?? known.get(String(order.order_sn).trim()) ?? shippedAt(order),
      updated_at: new Date().toISOString(),
    })),
    { onConflict: "user_id,order_sn" },
  );
  if (error) throw new Error(`[prazo dos pedidos] ${error.message}`);
}
