import { nickname, sameTerm, searchPieces } from "@/lib/stock-names";
import type { Piece, Plan } from "@/lib/stock-plan";

/**
 * Monta o cartão que o usuário confirma (puro, coberto por scripts/test-stock.ts).
 * A IA só diz o que entendeu; os totais e as opções de anúncio saem daqui.
 */

export type MovementKind = "count" | "produced" | "loss" | "return";
export type Option = { variant_id: string; kind: MovementKind; quantity: number; label: string; listing: string; sold60: number; result: string };
/** options[0] é a mais provável. Mais de uma opção = o nome serve para mais de um anúncio. */
export type Row = { source: "order" | "item"; term: string; options: Option[] };
export type Movement = { variant_id: string; kind: MovementKind; quantity: number };

export const ITEM_KINDS = ["contagem", "sobrando", "produzidas", "perdidas", "devolvidas"] as const;
export type ItemInput = { termo: string; candidatos: Piece[]; tipo: (typeof ITEM_KINDS)[number]; quantidade: number };
export type Scope = "nenhum" | "hoje" | "todos";

const MAX_OPTIONS = 5;
const day = (value: string | number) => new Date(value).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
const ready = (quantity: number) => (quantity === 1 ? "1 pronta" : `${quantity} prontas`);

export function buildRows(input: {
  plan: Pick<Plan, "pieces" | "openOrders">;
  scope: Scope;
  orderSns: string[];
  items: ItemInput[];
  learned: Map<string, string>;
  now: number;
}): Row[] {
  const { plan, scope, orderSns, items, learned, now } = input;
  const today = day(now);
  const sns = new Set(orderSns);
  const covered = plan.openOrders.filter((order) => sns.has(order.orderSn) || scope === "todos" || (scope === "hoje" && order.shipBy !== null && day(order.shipBy) <= today));
  const reserved = new Map<string, number>();
  for (const item of covered.flatMap((order) => order.items)) reserved.set(item.pieceId, (reserved.get(item.pieceId) ?? 0) + item.quantity);
  const declared = scope !== "nenhum" || sns.size > 0;

  const option = (piece: Piece, kind: MovementKind, quantity: number, result: string): Option =>
    ({ variant_id: piece.id, kind, quantity, label: nickname(piece.name), listing: piece.name, sold60: piece.sold60, result });

  const rows: Row[] = [];
  for (const [id, quantity] of reserved) {
    const piece = plan.pieces.find((entry) => entry.id === id);
    // Se a contagem já cobre os pedidos, não há o que corrigir.
    if (!piece || (piece.ready !== null && piece.ready >= quantity)) continue;
    rows.push({ source: "order", term: "", options: [option(piece, "count", quantity, `${ready(quantity)}, já de pedido`)] });
  }

  for (const item of items) {
    const known = [...learned].find(([term]) => sameTerm(term, item.termo))?.[1];
    const matches = searchPieces(plan.pieces, item.termo);
    const pieces = [...new Map([...item.candidatos, ...matches].map((piece) => [piece.id, piece])).values()].slice(0, MAX_OPTIONS);
    const remembered = matches.find((piece) => piece.id === known) ?? item.candidatos.find((piece) => piece.id === known);
    // Escolha já feita antes para esta mesma expressão vai para a frente e fica marcada.
    const ordered = remembered ? [remembered, ...pieces.filter((piece) => piece.id !== remembered.id)].slice(0, MAX_OPTIONS) : pieces;
    rows.push({
      source: "item",
      term: item.termo.trim(),
      options: ordered.map((piece) => {
        const quantity = item.quantidade;
        if (item.tipo === "sobrando") {
          const orders = declared ? reserved.get(piece.id) ?? 0 : piece.open;
          return option(piece, "count", orders + quantity, orders ? `${ready(orders + quantity)}: ${orders} de pedido e ${quantity} a mais` : `${ready(quantity)}, fora dos pedidos`);
        }
        if (item.tipo === "contagem") return option(piece, "count", quantity, `${ready(quantity)} no total`);
        if (item.tipo === "perdidas") return option(piece, "loss", quantity, `menos ${quantity} (perda)`);
        return option(piece, item.tipo === "produzidas" ? "produced" : "return", quantity, `mais ${quantity} (${item.tipo === "produzidas" ? "terminou de imprimir" : "devolução"})`);
      }),
    });
  }
  return rows;
}

/** Aplica as escolhas e junta o que caiu na mesma peça, para a ordem de gravação não importar. */
export function resolveRows(rows: Row[], choices: number[] = []) {
  const chosen = rows.map((row, index) => ({ row, option: row.options[choices[index] ?? 0] ?? row.options[0] }));
  const counted = new Set(chosen.filter(({ row, option }) => row.source === "item" && option.kind === "count").map(({ option }) => option.variant_id));
  // O total informado para uma peça já inclui a parte dos pedidos dela.
  const visible = chosen.filter(({ row, option }) => row.source === "item" || !counted.has(option.variant_id));

  const items: Movement[] = [];
  for (const kind of ["count", "produced", "return", "loss"] as const) {
    for (const { option } of visible.filter((entry) => entry.option.kind === kind)) {
      const count = items.find((item) => item.variant_id === option.variant_id && item.kind === "count");
      if (count && kind === "count") count.quantity = option.quantity;
      else if (count) count.quantity = Math.max(0, count.quantity + (kind === "loss" ? -option.quantity : option.quantity));
      else items.push({ variant_id: option.variant_id, kind, quantity: option.quantity });
    }
  }
  return {
    items,
    summary: visible.map(({ option }) => `${option.label}: ${option.result}`).join("\n"),
    learned: visible.filter(({ row }) => row.source === "item" && row.term).map(({ row, option }) => ({ term: row.term, variant_id: option.variant_id })),
    hidden: chosen.map((entry) => !visible.includes(entry)),
  };
}
