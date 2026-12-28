import { z } from "zod";
import { askStockAi, readOpenAi } from "@/lib/stock-ai";
import { check, stockRoute } from "@/lib/stock-api";
import { decideAction, learnedChoices, readDecision } from "@/lib/stock-chat";
import { SETUP_MESSAGE, loadPlan } from "@/lib/stock-data";
import { isMissingTable } from "@/lib/order-status";

export const maxDuration = 180;
const FIELDS = "id,role,content,action_id,created_at,stock_actions(status,payload)";

export const GET = stockRoute(async ({ supabase }) => {
  const { data, error } = await supabase.from("stock_chat_messages").select(FIELDS).order("created_at", { ascending: false }).limit(200);
  if (isMissingTable(error)) throw new Error(SETUP_MESSAGE);
  check(error);
  return { messages: (data ?? []).reverse(), configured: Boolean(await readOpenAi(supabase)) };
});

export const POST = stockRoute(async ({ supabase, userId }, request) => {
  const parsed = z.object({ message: z.string().trim().min(1).max(4000) }).safeParse(await request.json());
  if (!parsed.success) throw new Error("Digite uma mensagem de até 4.000 letras.");
  const { message } = parsed.data;

  const config = await readOpenAi(supabase);
  if (!config) throw new Error("Em Configurações, escolha OpenAI como provedor e salve sua API Key.");

  // "Sim" só vale para a proposta que está na última resposta, nunca para uma antiga.
  const last = await supabase.from("stock_chat_messages").select("role,action_id,stock_actions(status)").order("created_at", { ascending: false }).limit(1).maybeSingle();
  check(last.error);
  const lastAction = last.data?.stock_actions as unknown as { status: string } | null;
  const pendingId = last.data?.role === "assistant" && lastAction?.status === "pending" ? (last.data.action_id as string) : null;
  const decision = pendingId ? readDecision(message) : null;

  check((await supabase.from("stock_chat_messages").insert({ role: "user", content: message })).error);

  let reply: { text: string; action: { id: string } | null };
  if (pendingId && decision !== null) {
    reply = { text: await decideAction(supabase, pendingId, decision), action: null };
  } else {
    const [history, plan, learned] = await Promise.all([
      supabase.from("stock_chat_messages").select("role,content,stock_actions(status,summary)").order("created_at", { ascending: false }).limit(20),
      loadPlan(supabase, userId),
      learnedChoices(supabase),
    ]);
    check(history.error);
    reply = await askStockAi({ supabase, plan, config, learned, history: (history.data ?? []).reverse().map((row) => {
      const card = row.stock_actions as unknown as { status: string; summary: string } | null;
      const state = card?.status === "applied" ? "ele confirmou" : card?.status === "cancelled" ? "cancelado, nada foi salvo" : "ele ainda não confirmou";
      return { role: row.role as "user" | "assistant", content: card ? `${row.content}\n[Cartão mostrado: ${card.summary.replace(/\n/g, "; ")}. Situação: ${state}]` : row.content };
    }) });
  }

  const saved = await supabase.from("stock_chat_messages").insert({ role: "assistant", content: reply.text, action_id: reply.action?.id ?? null }).select(FIELDS).single();
  check(saved.error);
  return { message: saved.data, changed: decision === true };
});
