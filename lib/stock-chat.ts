import type { SupabaseClient } from "@supabase/supabase-js";

/** "sim" e "não" são resolvidos pelo sistema, sem passar pela IA. */
export function readDecision(message: string): boolean | null {
  const text = message.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z ]/g, "").trim();
  if (/^(sim|s|ok|okay|confirmo|confirma|confirmar|confirmado|pode|pode sim|pode lancar|isso|isso mesmo|certo|sim pode|sim confirmo)$/.test(text)) return true;
  if (/^(nao|n|cancela|cancelar|errado|esta errado|ta errado|nao confirma)$/.test(text)) return false;
  return null;
}

export async function decideAction(supabase: SupabaseClient, id: string, apply: boolean) {
  const { data, error } = await supabase.rpc("decide_stock_action", { p_action: id, p_apply: apply });
  if (error) throw new Error(error.message);
  return apply ? `Salvo:\n${data}` : "Cancelado. Nada foi alterado.";
}
