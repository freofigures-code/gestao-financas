import type { Job, Piece, Plan, StockSettings } from "@/lib/stock-plan";

export type PlanResponse = Plan & { settings: StockSettings; syncedAt: string | null; warning: string | null; firstSale: string | null };
export type { Job, Piece, StockSettings };

export async function stockFetch<T>(path: string, init?: { method: string; body: unknown }): Promise<T> {
  const response = await fetch(`/api/stock/${path}`, init ? { method: init.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(init.body) } : { cache: "no-store" });
  const body = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? "Falha na comunicação com o sistema.");
  return body as T;
}

export function when(value: string | null) {
  if (!value) return "sem prazo";
  const date = new Date(value);
  const zone = { timeZone: "America/Sao_Paulo" } as const;
  const day = (input: Date) => input.toLocaleDateString("pt-BR", zone);
  const time = date.toLocaleTimeString("pt-BR", { ...zone, hour: "2-digit", minute: "2-digit" });
  if (day(date) === day(new Date())) return `hoje ${time}`;
  if (day(date) === day(new Date(Date.now() + 86_400_000))) return `amanhã ${time}`;
  return `${date.toLocaleDateString("pt-BR", { ...zone, day: "2-digit", month: "2-digit" })} ${time}`;
}

export const hoursLabel = (hours: number) => `${Math.floor(hours)}h${Math.round((hours % 1) * 60) ? String(Math.round((hours % 1) * 60)).padStart(2, "0") : ""}`;
