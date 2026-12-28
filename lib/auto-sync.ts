import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import { readShopeeConfig, refreshOrdersIfStale, runOnce, syncRecentShopeeData } from "@/lib/shopee-sync";

const TICK_MS = 10 * 60 * 1000;
const FINANCE_EVERY_MS = 6 * 60 * 60 * 1000;
const FINANCE_RETRY_MS = 60 * 60 * 1000;

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

async function syncUser(userId: string) {
  const admin = createAdminClient();
  const save = async (values: Record<string, unknown>) => {
    const { error } = await admin.from("auto_sync_status").upsert({ user_id: userId, ...values });
    if (error) console.error("[sincronização automática] situação não salva:", error.message);
  };
  const config = await readShopeeConfig(userId);
  if (!config?.shopId || !config.refreshToken) return;

  try {
    await refreshOrdersIfStale(userId, TICK_MS / 2);
    await save({ orders_ok_at: new Date().toISOString(), last_error: null });
  } catch (error) {
    console.error("[sincronização automática] pedidos:", describe(error));
    await save({ last_error: describe(error), last_error_at: new Date().toISOString() });
    return;
  }

  const { data } = await admin.from("auto_sync_status").select("finance_tried_at").eq("user_id", userId).maybeSingle();
  const tried = data?.finance_tried_at ? Date.parse(data.finance_tried_at) : 0;
  const due = !config.lastSyncAt || Date.now() - config.lastSyncAt > FINANCE_EVERY_MS;
  if (!due || Date.now() - tried < FINANCE_RETRY_MS) return;
  await save({ finance_tried_at: new Date().toISOString() });
  try {
    console.log("[sincronização automática]", await syncRecentShopeeData(userId));
    await save({ finance_ok_at: new Date().toISOString() });
  } catch (error) {
    console.error("[sincronização automática] financeiro:", describe(error));
    await save({ last_error: describe(error), last_error_at: new Date().toISOString() });
  }
}

export function syncAllUsers() {
  return runOnce("auto-sync", async () => {
    const { data, error } = await createAdminClient().from("integration_settings").select("user_id").not("shopee_api_key_ciphertext", "is", null);
    if (error) throw new Error(error.message);
    for (const row of data ?? []) await syncUser(row.user_id as string);
  });
}

/** Roda dentro do próprio servidor, sem depender de alguém abrir o painel. */
export function startAutoSync() {
  const scope = globalThis as typeof globalThis & { __freoAutoSync?: boolean };
  if (scope.__freoAutoSync) return;
  scope.__freoAutoSync = true;
  const tick = () => { syncAllUsers().catch((error) => console.error("[sincronização automática]", describe(error))); };
  setTimeout(tick, 20_000).unref();
  setInterval(tick, TICK_MS).unref();
}
