import "server-only";

import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { SETUP_MESSAGE } from "@/lib/stock-data";

type Session = { supabase: Awaited<ReturnType<typeof createClient>>; userId: string };

export function stockRoute(handler: (session: Session, request: Request) => Promise<unknown>) {
  return async (request: Request) => {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: "Não autorizado" }, { status: 401 });
    try {
      return NextResponse.json(await handler({ supabase, userId: user.id }, request));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Falha inesperada";
      return NextResponse.json({ error: message, setup: message === SETUP_MESSAGE }, { status: 400 });
    }
  };
}

export function check(error: { message: string } | null) {
  if (error) throw new Error(error.message);
}
