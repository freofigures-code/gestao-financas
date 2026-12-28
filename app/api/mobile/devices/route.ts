import crypto from "node:crypto";
import { z } from "zod";
import { hashSecret } from "@/lib/crypto";
import { check, stockRoute } from "@/lib/stock-api";

/** O app chama esta rota já logado e recebe um código que só serve para ler avisos. */
export const POST = stockRoute(async ({ supabase }, request) => {
  const { name } = z.object({ name: z.string().trim().min(1).max(80) }).parse(await request.json());
  const token = crypto.randomBytes(32).toString("base64url");
  check((await supabase.from("mobile_devices").delete().eq("name", name)).error);
  check((await supabase.from("mobile_devices").insert({ name, token_hash: hashSecret(token) })).error);
  return { token };
});
