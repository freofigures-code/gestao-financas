/**
 * Regras de estoque e produção sob demanda (puras, cobertas por scripts/test-stock.ts).
 * A IA nunca faz estas contas: ela apenas lê o resultado.
 */

export type Printer = { name: string; max_cm: number };
export type StockSettings = { printers: Printer[]; day_start: number; day_end: number; cover_days: number };
export const DEFAULT_SETTINGS: StockSettings = {
  printers: [{ name: "K2 Plus", max_cm: 35 }, { name: "Ender 3 V3 KE", max_cm: 24 }],
  day_start: 8,
  day_end: 24,
  cover_days: 3,
};

export type VariantInput = { id: string; name: string; hours: number | null; grams: number | null };
export type MovementInput = { variant_id: string; kind: "count" | "produced" | "loss" | "return"; quantity: number; created_at: string };
export type OrderInput = {
  sn: string;
  soldOn: string;
  paid: boolean;
  status: string | null;
  shipBy: string | null;
  shippedAt: string | null;
  items: { variantId: string; quantity: number }[];
};

export type Piece = {
  id: string;
  name: string;
  hours: number | null;
  sizeCm: number | null;
  /** Peças prontas na mão, incluindo as embaladas que ainda não saíram. null = nunca contada. */
  ready: number | null;
  /** Unidades em pedidos pagos ainda não enviados. */
  open: number;
  /** O que sobra depois de atender os pedidos abertos. */
  free: number;
  sold14: number;
  sold30: number;
  sold60: number;
  target: number;
};

export type Job = {
  pieceId: string;
  piece: string;
  reason: "order" | "restock";
  orderSn: string | null;
  shipBy: string | null;
  hours: number;
  hoursMissing: boolean;
  printer: string | null;
  start: string | null;
  end: string | null;
  late: boolean;
  problem: string | null;
};

export type Plan = {
  pieces: Piece[];
  openOrders: { orderSn: string; shipBy: string | null; items: { pieceId: string; quantity: number }[] }[];
  jobs: Job[];
  ready: { orderSn: string; shipBy: string | null; items: string[] }[];
  toCheck: { orderSn: string; shipBy: string | null; piece: string; quantity: number }[];
};

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SP_OFFSET = -3 * HOUR;
const OPEN = new Set(["READY_TO_SHIP", "PROCESSED", "RETRY_SHIP", "INVOICE_PENDING"]);
const MAX_UNITS_PER_ORDER = 3;
const FALLBACK_HOURS = 4;
const MAX_RESTOCK_JOBS = 30;

export const isOpenOrder = (order: OrderInput) => order.paid && order.status !== null && OPEN.has(order.status);

/** Tamanho em cm a partir do nome da variação ("Clorida,20cm", "15m" digitado errado, etc.). */
export function pieceSize(variantName: string): number | null {
  const match = variantName.match(/(\d{1,2})\s*c?m\b/i);
  return match ? Number(match[1]) : null;
}

/** Resolve "é a mesma peça" até a peça principal. */
export function mainVariant(id: string, links: Map<string, string>) {
  let current = id;
  for (let hop = 0; hop < 5; hop += 1) {
    const next = links.get(current);
    if (!next || next === current) break;
    current = next;
  }
  return current;
}

/**
 * Quantas manter prontas: a menor quantidade que teria bastado em 95% dos períodos de `coverDays`
 * dos últimos 60 dias. Um pedido enorme isolado é limitado para não inflar o estoque.
 */
export function stockTarget(dailyUnits: number[], orders: number, coverDays: number) {
  const total = dailyUnits.reduce((sum, value) => sum + value, 0);
  if (total < 3 || orders < 2) return 0;
  const windows: number[] = [];
  for (let end = coverDays; end <= dailyUnits.length; end += 1) {
    windows.push(dailyUnits.slice(end - coverDays, end).reduce((sum, value) => sum + value, 0));
  }
  windows.sort((a, b) => a - b);
  return Math.max(1, windows[Math.min(windows.length - 1, Math.ceil(windows.length * 0.95) - 1)] ?? 1);
}

function dayNumber(date: string) {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / DAY);
}

export function buildPlan(input: {
  variants: VariantInput[];
  links: { variant_id: string; main_variant_id: string }[];
  movements: MovementInput[];
  orders: OrderInput[];
  settings: StockSettings;
  now: number;
}): Plan {
  const { settings, now } = input;
  const links = new Map(input.links.map((link) => [link.variant_id, link.main_variant_id]));
  const main = (id: string) => mainVariant(id, links);
  const today = Math.floor((now + SP_OFFSET) / DAY);

  const movements = new Map<string, MovementInput[]>();
  for (const movement of [...input.movements].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
    const id = main(movement.variant_id);
    movements.set(id, [...(movements.get(id) ?? []), movement]);
  }

  // Demanda e saídas por peça.
  const daily = new Map<string, number[]>();
  const orderCount = new Map<string, number>();
  const raw = new Map<string, { s14: number; s30: number; s60: number }>();
  const open = new Map<string, number>();
  const shipped = new Map<string, { at: number; quantity: number }[]>();
  for (const order of input.orders) {
    const quantities = new Map<string, number>();
    for (const item of order.items) quantities.set(main(item.variantId), (quantities.get(main(item.variantId)) ?? 0) + item.quantity);
    for (const [id, quantity] of quantities) {
      if (order.paid) {
        const age = today - dayNumber(order.soldOn);
        if (age >= 0 && age < 60) {
          const series = daily.get(id) ?? Array<number>(60).fill(0);
          series[59 - age] += Math.min(quantity, MAX_UNITS_PER_ORDER);
          daily.set(id, series);
          orderCount.set(id, (orderCount.get(id) ?? 0) + 1);
          const sums = raw.get(id) ?? { s14: 0, s30: 0, s60: 0 };
          sums.s60 += quantity;
          if (age < 30) sums.s30 += quantity;
          if (age < 14) sums.s14 += quantity;
          raw.set(id, sums);
        }
      }
      if (isOpenOrder(order)) open.set(id, (open.get(id) ?? 0) + quantity);
      if (order.shippedAt) shipped.set(id, [...(shipped.get(id) ?? []), { at: Date.parse(order.shippedAt), quantity }]);
    }
  }

  const pieces: Piece[] = input.variants
    .filter((variant) => main(variant.id) === variant.id)
    .map((variant) => {
      const history = movements.get(variant.id) ?? [];
      let ready: number | null = null;
      if (history.length > 0) {
        // Última contagem + o que entrou − perdas − o que foi enviado depois dela.
        const lastCount = history.map((item) => item.kind).lastIndexOf("count");
        const base = lastCount >= 0 ? history[lastCount] : null;
        const since = Date.parse(base?.created_at ?? history[0].created_at);
        ready = base?.quantity ?? 0;
        for (const item of history.slice(lastCount + 1)) ready += item.kind === "loss" ? -item.quantity : item.quantity;
        for (const item of shipped.get(variant.id) ?? []) if (item.at > since) ready -= item.quantity;
        ready = Math.max(0, ready);
      }
      const openUnits = open.get(variant.id) ?? 0;
      const sums = raw.get(variant.id) ?? { s14: 0, s30: 0, s60: 0 };
      return {
        id: variant.id,
        name: variant.name,
        hours: variant.hours && variant.hours > 0 ? variant.hours : null,
        sizeCm: pieceSize(variant.name.split(" · ").pop() ?? variant.name),
        ready,
        open: openUnits,
        free: Math.max(0, (ready ?? 0) - openUnits),
        sold14: sums.s14,
        sold30: sums.s30,
        sold60: sums.s60,
        target: stockTarget(daily.get(variant.id) ?? [], orderCount.get(variant.id) ?? 0, settings.cover_days),
      };
    });
  const byId = new Map(pieces.map((piece) => [piece.id, piece]));

  const job = (piece: Piece, reason: Job["reason"], orderSn: string | null, shipBy: string | null): Job => ({
    pieceId: piece.id,
    piece: piece.name,
    reason,
    orderSn,
    shipBy,
    hours: piece.hours ?? FALLBACK_HOURS,
    hoursMissing: piece.hours === null,
    printer: null,
    start: null,
    end: null,
    late: false,
    problem: null,
  });

  // Pedidos abertos: o que está pronto vai primeiro para quem vence antes.
  const stock = new Map(pieces.map((piece) => [piece.id, piece.ready]));
  const due = (value: string | null) => (value ? Date.parse(value) : Number.MAX_SAFE_INTEGER);
  const urgent: Job[] = [];
  const ready: Plan["ready"] = [];
  const toCheck: Plan["toCheck"] = [];
  const openOrders: Plan["openOrders"] = [];
  for (const order of input.orders.filter(isOpenOrder).sort((a, b) => due(a.shipBy) - due(b.shipBy) || a.sn.localeCompare(b.sn))) {
    openOrders.push({ orderSn: order.sn, shipBy: order.shipBy, items: order.items.map((item) => ({ pieceId: main(item.variantId), quantity: item.quantity })) });
    let complete = true;
    const names: string[] = [];
    for (const item of order.items) {
      const piece = byId.get(main(item.variantId));
      if (!piece) continue;
      names.push(item.quantity > 1 ? `${item.quantity}x ${piece.name}` : piece.name);
      const available = stock.get(piece.id);
      if (available === null || available === undefined) {
        // Sem contagem não dá para saber se está pronta: vai para a fila, mas pede conferência.
        const same = toCheck.find((entry) => entry.orderSn === order.sn && entry.piece === piece.name);
        if (same) same.quantity += item.quantity;
        else toCheck.push({ orderSn: order.sn, shipBy: order.shipBy, piece: piece.name, quantity: item.quantity });
      }
      const used = Math.min(available ?? 0, item.quantity);
      if (available != null) stock.set(piece.id, available - used);
      for (let unit = used; unit < item.quantity; unit += 1) {
        complete = false;
        urgent.push(job(piece, "order", order.sn, order.shipBy));
      }
    }
    if (complete) ready.push({ orderSn: order.sn, shipBy: order.shipBy, items: names });
  }

  // Reposição: primeiro o que acaba antes. Só para peças contadas, senão reporia no escuro.
  const restock: Job[] = [];
  const need = pieces
    .filter((piece) => piece.ready !== null && piece.target > (stock.get(piece.id) ?? 0))
    .map((piece) => ({ piece, have: stock.get(piece.id) ?? 0, rate: Math.max(piece.sold30 / 30, piece.sold60 / 60) }));
  while (restock.length < MAX_RESTOCK_JOBS) {
    const next = need
      .filter((entry) => entry.have < entry.piece.target)
      .sort((a, b) => a.have / a.rate - b.have / b.rate || b.rate - a.rate)[0];
    if (!next) break;
    restock.push(job(next.piece, "restock", null, null));
    next.have += 1;
  }

  // Impressoras: uma peça por vez; só começa quando há alguém acordado, mas pode terminar de madrugada.
  const nextStart = (time: number) => {
    const local = time + SP_OFFSET;
    const midnight = Math.floor(local / DAY) * DAY;
    const hour = (local - midnight) / HOUR;
    if (hour < settings.day_start) return midnight + settings.day_start * HOUR - SP_OFFSET;
    if (hour >= settings.day_end) return midnight + DAY + settings.day_start * HOUR - SP_OFFSET;
    return time;
  };
  const machines = settings.printers.map((printer) => ({ ...printer, free: nextStart(now) }));
  const fits = (machine: Printer, entry: Job) => (byId.get(entry.pieceId)?.sizeCm ?? 0) <= machine.max_cm;
  const waiting = [...urgent, ...restock];
  const jobs: Job[] = [];
  for (let index = waiting.length - 1; index >= 0; index -= 1) {
    if (!machines.some((machine) => fits(machine, waiting[index]))) {
      jobs.push({ ...waiting[index], problem: "Não cabe em nenhuma impressora cadastrada" });
      waiting.splice(index, 1);
    }
  }
  while (waiting.length > 0) {
    const machine = machines
      .filter((candidate) => waiting.some((entry) => fits(candidate, entry)))
      .sort((a, b) => a.free - b.free || a.max_cm - b.max_cm)[0];
    const options = waiting.filter((entry) => fits(machine, entry));
    let chosen = options[0];
    if (chosen.reason === "restock") {
      // Última carga do dia: a peça mais longa aproveita a madrugada.
      const local = machine.free + SP_OFFSET;
      const hour = (local - Math.floor(local / DAY) * DAY) / HOUR;
      if (hour >= settings.day_end - 3) chosen = options.reduce((best, entry) => (entry.hours > best.hours ? entry : best), chosen);
    }
    waiting.splice(waiting.indexOf(chosen), 1);
    const end = machine.free + chosen.hours * HOUR;
    jobs.push({
      ...chosen,
      printer: machine.name,
      start: new Date(machine.free).toISOString(),
      end: new Date(end).toISOString(),
      late: chosen.shipBy !== null && end > Date.parse(chosen.shipBy),
    });
    machine.free = nextStart(end);
  }
  jobs.sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""));

  pieces.sort((a, b) => b.sold60 - a.sold60 || a.name.localeCompare(b.name));
  return { pieces, openOrders, jobs, ready, toCheck };
}
