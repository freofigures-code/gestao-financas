import { z } from "zod";
import { check, stockRoute } from "@/lib/stock-api";

const schema = z.object({
  variant_id: z.string().uuid(),
  kind: z.enum(["count", "produced", "loss", "return"]),
  quantity: z.number().int().min(0).max(9999),
});

export const POST = stockRoute(async ({ supabase }, request) => {
  const item = schema.parse(await request.json());
  check((await supabase.rpc("record_stock_movements", { p_items: [item], p_source: "manual" })).error);
  return { ok: true };
});
