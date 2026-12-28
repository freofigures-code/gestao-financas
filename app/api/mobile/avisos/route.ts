import { NextResponse } from "next/server";
import Decimal from "decimal.js";
import { syncAllUsers } from "@/lib/auto-sync";
import { hashSecret } from "@/lib/crypto";
import { todaySaoPaulo } from "@/lib/date";
import { buildNotices } from "@/lib/mobile-notices";
import { loadPlan } from "@/lib/stock-data";
import { createAdminClient } from "@/lib/supabase/admin";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!token) return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
  const admin = createAdminClient();
  const device = await admin.from("mobile_devices").select("id,user_id").eq("token_hash", hashSecret(token)).maybeSingle();
  if (device.error) return NextResponse.json({ error: "Falha ao validar o aparelho" }, { status: 503 });
  if (!device.data) return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
  const userId = device.data.user_id as string;

  try {
    const today = todaySaoPaulo();
    const now = Date.now();
    // Responde na hora com o que está no banco; quem busca na Shopee é a rotina do servidor.
    const [plan, sales, recent, status] = await Promise.all([
      loadPlan(admin, userId, { refresh: false }),
      admin.from("sales").select("gross_total").eq("user_id", userId).eq("status", "paid").eq("sold_at", today),
      admin.from("shopee_order_status").select("order_sn").eq("user_id", userId).gte("paid_at", new Date(now - 24 * 3_600_000).toISOString()),
      admin.from("auto_sync_status").select("last_error").eq("user_id", userId).maybeSingle(),
    ]);
    const failed = sales.error ?? recent.error ?? status.error;
    if (failed) throw new Error(failed.message);
    if (!plan.syncedAt || now - Date.parse(plan.syncedAt) > 15 * 60 * 1000) void syncAllUsers().catch(() => undefined);

    const sns = (recent.data ?? []).map((row) => row.order_sn as string);
    const orders = sns.length
      ? await admin.from("sales").select("order_sn,gross_total,sale_items(product_name_snapshot,variant_name_snapshot)").eq("user_id", userId).eq("status", "paid").in("order_sn", sns)
      : { data: [], error: null };
    if (orders.error) throw new Error(orders.error.message);
    await admin.from("mobile_devices").update({ last_seen_at: new Date(now).toISOString() }).eq("id", device.data.id);

    return NextResponse.json({
      syncedAt: plan.syncedAt,
      ...buildNotices({
        plan,
        now,
        today: { orders: (sales.data ?? []).length, gross: (sales.data ?? []).reduce((sum, sale) => sum.plus(sale.gross_total), new Decimal(0)).toFixed(2) },
        newOrders: (orders.data ?? []).map((sale: any) => ({
          sn: sale.order_sn,
          gross: new Decimal(sale.gross_total).toFixed(2),
          items: [...new Set<string>((sale.sale_items ?? []).map((item: any) => `${item.product_name_snapshot} · ${item.variant_name_snapshot}`))],
        })),
        syncError: status.data?.last_error ?? null,
      }),
    });
  } catch (error) {
    console.error("[avisos do app]", error);
    return NextResponse.json({ error: error instanceof Error ? error.message : "Falha ao montar os avisos" }, { status: 500 });
  }
}
