import { DEFAULT_SETTINGS, buildPlan, pieceSize, stockTarget, type OrderInput } from "../lib/stock-plan";
import { shippedAt } from "../lib/order-status";
import { buildNotices, shortName } from "../lib/mobile-notices";

function eq(actual: unknown, expected: unknown, label: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: esperado ${JSON.stringify(expected)}, recebido ${JSON.stringify(actual)}`);
}
const now = Date.parse("2026-12-28T13:00:00Z"); // 10h em São Paulo
const variants = [
  { id: "ns15", name: "Nossa Senhora · 15Cm", hours: 5, grams: 100 },
  { id: "ns15b", name: "Nossa Senhora anúncio novo · Nossa Senhora,15Cm", hours: null, grams: null },
  { id: "sf20", name: "Sagrada Família · 20cm", hours: 9, grams: 200 },
  { id: "sf25", name: "Sagrada Família · 25cm", hours: 14, grams: 330 },
];
const order = (sn: string, items: [string, number][], extra: Partial<OrderInput> = {}): OrderInput => ({
  sn, soldOn: "2026-12-27", paid: true, status: "READY_TO_SHIP", shipBy: "2026-12-29T02:59:59Z", shippedAt: null,
  items: items.map(([variantId, quantity]) => ({ variantId, quantity })), ...extra,
});
const base = { variants, links: [{ variant_id: "ns15b", main_variant_id: "ns15" }], movements: [], orders: [], settings: DEFAULT_SETTINGS, now };
const count = (variant_id: string, quantity: number, at = "2026-12-27T12:00:00Z") => ({ variant_id, kind: "count" as const, quantity, created_at: at });

eq([pieceSize("Clorida,20cm"), pieceSize("15m"), pieceSize("Padrão"), pieceSize("São José e Menino Jesus,10Cm")], [20, 15, null, 10], "tamanho");

// O caso do Kevyn: um pedido com 15 + 20 + 25 cm.
let plan = buildPlan({ ...base, movements: [count("ns15", 0), count("sf20", 0), count("sf25", 0)], orders: [order("A", [["ns15", 1], ["sf20", 1], ["sf25", 1]])] });
eq(plan.jobs.length, 3, "três impressões");
eq(plan.jobs.find((job) => job.pieceId === "sf25")!.printer, "K2 Plus", "25 cm só cabe na K2 Plus");
eq(plan.jobs.find((job) => job.pieceId === "sf25")!.late, true, "do zero, atrasa");
plan = buildPlan({ ...base, movements: [count("ns15", 2), count("sf20", 1), count("sf25", 1)], orders: [order("A", [["ns15", 1], ["sf20", 1], ["sf25", 1]])] });
eq([plan.jobs.length, plan.ready.length], [0, 1], "com prateleira, sai na hora");

// Anúncio duplicado é a mesma peça; pronta vai para o prazo mais curto.
plan = buildPlan({ ...base, movements: [count("ns15", 1)], orders: [
  order("DEPOIS", [["ns15b", 1]], { shipBy: "2026-12-31T02:59:59Z" }), order("ANTES", [["ns15", 1]])] });
eq([plan.ready.map((item) => item.orderSn), plan.jobs.map((job) => job.orderSn)], [["ANTES"], ["DEPOIS"]], "prioridade por prazo");
eq(plan.pieces.find((piece) => piece.id === "ns15")!.open, 2, "soma anúncios ligados");
eq(plan.pieces.some((piece) => piece.id === "ns15b"), false, "anúncio ligado não aparece duplicado");

// Baixa automática só do que saiu depois da contagem.
plan = buildPlan({ ...base,
  movements: [count("ns15", 5), { variant_id: "ns15", kind: "produced", quantity: 3, created_at: "2026-12-27T20:00:00Z" }, { variant_id: "ns15", kind: "loss", quantity: 1, created_at: "2026-12-27T21:00:00Z" }],
  orders: [
    order("VELHO", [["ns15", 2]], { status: "SHIPPED", shippedAt: "2026-12-26T20:00:00Z" }),
    order("NOVO", [["ns15b", 2]], { status: "SHIPPED", shippedAt: "2026-12-27T23:00:00Z" }),
    order("CANCELADO", [["ns15", 4]], { status: "CANCELLED", paid: false })] });
eq(plan.pieces.find((piece) => piece.id === "ns15")!.ready, 5, "5 + 3 - 1 - 2");
plan = buildPlan({ ...base, movements: [{ variant_id: "sf20", kind: "produced", quantity: 4, created_at: "2026-12-27T20:00:00Z" }] });
eq(plan.pieces.find((piece) => piece.id === "sf20")!.ready, 4, "produção sem contagem começa do zero");

// Sem contagem: entra na fila e pede conferência, mas não inventa reposição.
plan = buildPlan({ ...base, orders: [order("A", [["sf20", 2]])] });
eq([plan.toCheck[0].quantity, plan.jobs.length, plan.jobs.every((job) => job.reason === "order")], [2, 2, true], "peça não contada");

// Alvo de estoque.
const series = (fill: (day: number) => number) => Array.from({ length: 60 }, (_, day) => fill(day));
eq(stockTarget(series((day) => (day === 5 ? 2 : 0)), 1, 3), 0, "baixo giro fica sob demanda");
eq(stockTarget(series((day) => (day % 2 ? 1 : 0)), 30, 3), 2, "um a cada dois dias");
eq(stockTarget(series((day) => ([4, 20, 40].includes(day) ? 1 : 0)), 3, 3), 1, "três vendas em 60 dias");

// Horário: peça que termina de madrugada libera a impressora só de manhã.
plan = buildPlan({ ...base, now: Date.parse("2026-12-29T01:00:00Z"), settings: { ...DEFAULT_SETTINGS, printers: [{ name: "K2 Plus", max_cm: 35 }] },
  movements: [count("ns15", 0)], orders: [order("A", [["ns15", 2]])] });
eq(plan.jobs.map((job) => job.start), ["2026-12-29T01:00:00.000Z", "2026-12-29T11:00:00.000Z"], "sem troca de peça de madrugada");
plan = buildPlan({ ...base, settings: { ...DEFAULT_SETTINGS, printers: [{ name: "Ender", max_cm: 24 }] }, movements: [count("sf25", 0)], orders: [order("A", [["sf25", 1]])] });
eq(plan.jobs[0].problem !== null, true, "avisa quando não cabe");

eq(shippedAt({ order_status: "READY_TO_SHIP", update_time: 10 }), null, "aberto não tem envio");
eq(shippedAt({ order_status: "COMPLETED", update_time: 900, ship_by_date: 500 }), new Date(500_000).toISOString(), "concluído não usa a data da entrega");

// Avisos do app.
const evening = Date.parse("2026-12-28T23:00:00Z"); // 20h
const night = { ...buildPlan({ ...base, now: evening, movements: [count("ns15", 1), count("sf20", 0), count("sf25", 0)], orders: [
  order("PRONTO", [["ns15", 1]], { shipBy: "2026-12-29T02:59:59Z" }), order("RISCO", [["sf25", 1]], { shipBy: "2026-12-29T02:59:59Z" })] }), settings: DEFAULT_SETTINGS, syncedAt: new Date(evening).toISOString() };
const notices = buildNotices({ plan: night, now: evening, today: { orders: 2, gross: "120.50" }, newOrders: [{ sn: "X", gross: "49.90", items: ["Nossa Senhora · 15Cm"] }], syncError: "x" });
eq(notices.summary.title, "Fim do dia: 1 pedido em risco", "título do resumo");
eq(notices.summary.text.includes("Enviar ainda hoje: 2 pedidos") && notices.summary.text.includes("K2 Plus: Sagrada Família 25cm"), true, "resumo do dia");
eq(notices.lastCall?.title, "2 pedidos vencem hoje", "último aviso");
eq(notices.alerts.map((alert) => alert.type), ["late", "sale"], "alertas; sem erro de sincronização quando os pedidos estão em dia");
eq(buildNotices({ plan: { ...night, jobs: [], ready: [] }, now: evening, today: { orders: 0, gross: "0.00" }, newOrders: [], syncError: null }).lastCall, null, "sem envio, sem último aviso");
eq(shortName("Sagrada Família Pia de Água Benta para Parede 25cm Imagem Religiosa · 20cm"), "Sagrada Família Pia de Água 20cm", "nome curto");

console.log("OK: estoque físico, alvo por peça, prazos e fila das impressoras validados.");
