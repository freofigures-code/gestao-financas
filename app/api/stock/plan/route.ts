import { loadPlan } from "@/lib/stock-data";
import { stockRoute } from "@/lib/stock-api";

export const maxDuration = 120;

export const GET = stockRoute(({ supabase, userId }, request) =>
  loadPlan(supabase, userId, { force: new URL(request.url).searchParams.get("atualizar") === "1" }));
