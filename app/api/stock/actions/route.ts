import { z } from "zod";
import { check, stockRoute } from "@/lib/stock-api";
import { decideAction } from "@/lib/stock-chat";

const schema = z.object({ id: z.string().uuid(), apply: z.boolean() });

export const POST = stockRoute(async ({ supabase }, request) => {
  const { id, apply } = schema.parse(await request.json());
  const content = await decideAction(supabase, id, apply);
  const { data, error } = await supabase.from("stock_chat_messages").insert({ role: "assistant", content }).select("id,role,content,created_at").single();
  check(error);
  return { message: data };
});
