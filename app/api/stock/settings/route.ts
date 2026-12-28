import { z } from "zod";
import { check, stockRoute } from "@/lib/stock-api";

const schema = z.object({
  printers: z.array(z.object({ name: z.string().trim().min(1).max(40), max_cm: z.number().positive().max(200) })).min(1).max(20),
  day_start: z.number().int().min(0).max(23),
  day_end: z.number().int().min(1).max(24),
  cover_days: z.number().int().min(1).max(14),
}).refine((value) => value.day_end > value.day_start);

export const PUT = stockRoute(async ({ supabase, userId }, request) => {
  const parsed = schema.safeParse(await request.json());
  if (!parsed.success) throw new Error("Confira os nomes, os tamanhos e os horários.");
  check((await supabase.from("stock_settings").upsert({ user_id: userId, ...parsed.data })).error);
  return { ok: true };
});
