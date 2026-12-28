import type { SupabaseClient } from "@supabase/supabase-js";
import { termKey } from "@/lib/stock-names";
import { resolveRows, type Row } from "@/lib/stock-proposal";

/** "sim" e "não" são resolvidos pelo sistema, sem passar pela IA. */
export function readDecision(message: string): boolean | null {
  const text = message.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim();
  if (/^(sim|s|ss|ok|okay|blz|beleza|perfeito|correto|confirmo|confirma|confirmar|confirmado|salva|salvar|pode|pode sim|pode salvar|pode lancar|pode confirmar|isso|isso ai|isso mesmo|e isso|e isso mesmo|certo|ta certo|esta certo|sim pode|sim confirmo)$/.test(text)) return true;
  if (/^(nao|n|cancela|cancelar|errado|esta errado|ta errado|nao confirma)$/.test(text)) return false;
  return null;
}

export async function decideAction(supabase: SupabaseClient, id: string, apply: boolean, choices?: number[]) {
  if (apply) {
    const action = await supabase.from("stock_actions").select("payload").eq("id", id).eq("status", "pending").maybeSingle();
    if (action.error) throw new Error(action.error.message);
    const rows = action.data?.payload?.rows as Row[] | undefined;
    if (rows) {
      const { items, summary, learned } = resolveRows(rows, choices);
      const updated = await supabase.from("stock_actions").update({ summary, payload: { type: "movements", items, learned } }).eq("id", id).eq("status", "pending");
      if (updated.error) throw new Error(updated.error.message);
    }
  }
  const { data, error } = await supabase.rpc("decide_stock_action", { p_action: id, p_apply: apply });
  if (error) throw new Error(error.message);
  return apply ? `Salvo:\n${data}` : "Cancelado. Nada foi alterado.";
}

/** Anúncio que ele escolheu da última vez para cada expressão ("nossa senhora 15"). */
export async function learnedChoices(supabase: SupabaseClient) {
  const { data, error } = await supabase.from("stock_actions").select("payload").eq("status", "applied").order("decided_at", { ascending: false }).limit(200);
  if (error) throw new Error(error.message);
  const learned = new Map<string, string>();
  for (const entry of (data ?? []).flatMap((row) => (row.payload?.learned ?? []) as { term: string; variant_id: string }[])) {
    const key = termKey(entry.term);
    if (key && !learned.has(key)) learned.set(key, entry.variant_id);
  }
  return learned;
}
