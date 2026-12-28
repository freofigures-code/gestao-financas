import type { Plan, StockSettings } from "@/lib/stock-plan";

/** Textos dos avisos do app Android. Ficam no servidor para mudar sem reinstalar o APK. */

export type Alert = { key: string; type: "late" | "sale" | "out" | "sync"; title: string; text: string };
export type Notices = { summary: { title: string; text: string }; lastCall: { title: string; text: string } | null; alerts: Alert[] };

const zone = { timeZone: "America/Sao_Paulo" } as const;
const dayKey = (value: number | string) => new Date(value).toLocaleDateString("en-CA", zone);
const clock = (value: string) => new Date(value).toLocaleTimeString("pt-BR", { ...zone, hour: "2-digit", minute: "2-digit" });
const count = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;

/** Nomes de anúncio são longos: no aviso fica o começo do produto e a variação. */
export function shortName(name: string) {
  const [product, variant] = name.split(" · ");
  const words = product.split(/\s+/);
  let short = "";
  for (const word of words) {
    if ((short + " " + word).trim().length > 32) break;
    short = `${short} ${word}`.trim();
  }
  short = short.replace(/(\s+(de|da|do|das|dos|com|para|e))+$/i, "");
  return variant && variant !== "Padrão" ? `${short || product.slice(0, 32)} ${variant}` : short || product.slice(0, 32);
}

export function buildNotices(input: {
  plan: Plan & { settings: StockSettings; syncedAt: string | null };
  today: { orders: number; gross: string };
  newOrders: { sn: string; gross: string; items: string[] }[];
  syncError: string | null;
  now: number;
}): Notices {
  const { plan, now } = input;
  const today = dayKey(now);
  const orderJobs = plan.jobs.filter((job) => job.reason === "order");

  // Um pedido vence hoje se o prazo cai hoje ou já passou.
  const dueToday = new Map<string, { shipBy: string; ready: boolean }>();
  for (const order of plan.ready) if (order.shipBy && dayKey(order.shipBy) <= today) dueToday.set(order.orderSn, { shipBy: order.shipBy, ready: true });
  for (const job of orderJobs) if (job.orderSn && job.shipBy && dayKey(job.shipBy) <= today) dueToday.set(job.orderSn, { shipBy: job.shipBy, ready: false });

  const late = new Map<string, { shipBy: string | null; pieces: Set<string> }>();
  for (const job of orderJobs.filter((entry) => entry.late || entry.problem)) {
    const entry = late.get(job.orderSn!) ?? { shipBy: job.shipBy, pieces: new Set<string>() };
    entry.pieces.add(shortName(job.piece));
    late.set(job.orderSn!, entry);
  }

  // Última carga antes de dormir: a impressão que ocupa cada máquina na virada do dia.
  const midnight = Date.parse(`${today}T00:00:00-03:00`) + 24 * 3_600_000;
  const night = plan.settings.printers.flatMap((printer) => {
    const job = plan.jobs.filter((entry) => entry.printer === printer.name && entry.start && Date.parse(entry.start) < midnight).pop();
    return job ? [`${printer.name}: ${shortName(job.piece)}, a partir das ${clock(job.start!)}`] : [];
  });

  const lines = [
    `Vendas hoje: ${count(input.today.orders, "pedido", "pedidos")}, R$ ${input.today.gross.replace(".", ",")}`,
    dueToday.size ? `Enviar ainda hoje: ${count(dueToday.size, "pedido", "pedidos")}` : "Nenhum envio vence hoje",
    `Prontos para embalar: ${plan.ready.length}`,
    `Falta imprimir para pedidos: ${count(orderJobs.length, "peça", "peças")}`,
    ...(late.size ? [`Risco de atraso: ${count(late.size, "pedido", "pedidos")}`] : []),
    ...(night.length ? ["Deixe imprimindo:", ...night] : []),
    ...(plan.toCheck.length ? [`Conte o estoque: ${count(plan.toCheck.length, "peça de pedido nunca foi contada", "peças de pedidos nunca foram contadas")}`] : []),
  ];
  const stale = !plan.syncedAt || now - Date.parse(plan.syncedAt) > 2 * 3_600_000;
  if (stale) lines.push(plan.syncedAt ? `Atenção: pedidos lidos às ${clock(plan.syncedAt)}, pode faltar venda nova` : "Atenção: os pedidos ainda não foram lidos na Shopee");

  const alerts: Alert[] = [];
  for (const [sn, entry] of late) {
    alerts.push({ key: `late:${sn}`, type: "late", title: "Pedido com risco de atraso", text: `${[...entry.pieces].join(" + ")}\nPedido ${sn}${entry.shipBy ? `, enviar até ${dayKey(entry.shipBy) === today ? "hoje" : new Date(entry.shipBy).toLocaleDateString("pt-BR", { ...zone, day: "2-digit", month: "2-digit" })} ${clock(entry.shipBy)}` : ""}` });
  }
  for (const piece of plan.pieces) {
    if (piece.ready !== null && piece.target > 0 && piece.free === 0) {
      alerts.push({ key: `out:${piece.id}:${today}`, type: "out", title: "Acabou na prateleira", text: `${shortName(piece.name)}: nenhuma livre. O recomendado é manter ${piece.target}.` });
    }
  }
  for (const order of input.newOrders) {
    alerts.push({ key: `sale:${order.sn}`, type: "sale", title: `Venda nova: R$ ${order.gross.replace(".", ",")}`, text: order.items.map(shortName).join(" + ") });
  }
  if (input.syncError && stale) {
    alerts.push({ key: `sync:${today}`, type: "sync", title: "A Shopee não está sincronizando", text: input.syncError });
  }

  const pending = [...dueToday.values()];
  const missing = pending.filter((entry) => !entry.ready).length;
  const deadline = pending.map((entry) => entry.shipBy).sort()[0];
  return {
    summary: { title: late.size ? `Fim do dia: ${count(late.size, "pedido em risco", "pedidos em risco")}` : "Fim do dia na Freo", text: lines.join("\n") },
    lastCall: pending.length
      ? { title: `${count(pending.length, "pedido vence", "pedidos vencem")} hoje`, text: `${missing ? `${count(missing, "ainda precisa", "ainda precisam")} de impressão. ` : "Tudo pronto para levar. "}Primeiro prazo: ${dayKey(deadline) < today ? "já passou" : clock(deadline)}.` }
      : null,
    alerts,
  };
}
