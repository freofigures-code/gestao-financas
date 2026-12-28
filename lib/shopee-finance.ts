import Decimal from "decimal.js";

/**
 * Regras financeiras puras da Shopee (sem rede e sem banco), cobertas por scripts/test-finance.ts.
 * Referência: get_escrow_detail (order_income) e as linhas de "Detalhes de Renda" da Central do Vendedor.
 */

type Income = Record<string, unknown>;

const ZERO = new Decimal(0);

function num(value: unknown): Decimal | null {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  try {
    const decimal = new Decimal(String(value));
    return decimal.isFinite() ? decimal : null;
  } catch {
    return null;
  }
}

const cents = (value: Decimal) => value.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

/**
 * Faturamento bruto do pedido = "Subtotal dos Produtos" da Shopee:
 * preço dos produtos − cupom do vendedor − cashback em moedas do vendedor − reembolso.
 * Cupom pago pela Shopee não entra: ele não reduz o que o vendedor recebe.
 */
export function orderGross(listTotal: Decimal.Value, income: Income | null): Decimal {
  let base = cents(new Decimal(listTotal));
  if (!income) return base;

  // "Leve mais por menos": o preço do pedido vem antes do desconto do pacote.
  const items = Array.isArray(income.items) ? (income.items as Income[]) : [];
  if (items.some((item) => item?.activity_type === "bundle_deal")) {
    const discounted = items.map((item) => num(item?.discounted_price));
    if (discounted.every((value) => value !== null)) {
      const total = cents(discounted.reduce<Decimal>((sum, value) => sum.plus(value!), ZERO));
      if (total.gt(0) && total.lt(base)) base = total;
    }
  }

  const voucher = (num(income.voucher_from_seller) ?? ZERO).abs();
  const coins = (num(income.seller_coin_cash_back) ?? ZERO).abs();
  const returned = (num(income.seller_return_refund) ?? ZERO).abs();
  const refund = returned.isZero() ? (num(income.drc_adjustable_refund) ?? ZERO).abs() : returned;

  return Decimal.max(ZERO, cents(base.minus(voucher).minus(coins).minus(refund)));
}

/** Líquido = "Valor final" da Shopee: renda do pedido + ajustes/compensações posteriores. */
export function orderNet(income: Income): Decimal | null {
  const escrow = num(income.escrow_amount);
  if (escrow === null) return null;
  const list = Array.isArray(income.order_adjustment) ? (income.order_adjustment as Income[]) : [];
  const adjustment = list.length
    ? list.reduce<Decimal>((sum, entry) => sum.plus(num(entry?.amount) ?? ZERO), ZERO)
    : num(income.total_adjustment_amount) ?? ZERO;
  return cents(escrow.plus(adjustment));
}

/** Rateia um total entre as unidades, proporcional ao preço, sem perder nem criar centavos. */
export function distributeTotal(prices: Decimal.Value[], total: Decimal.Value): string[] {
  const weights = prices.map((price) => new Decimal(price));
  const sum = weights.reduce<Decimal>((acc, value) => acc.plus(value), ZERO);
  const target = cents(new Decimal(total)).mul(100);
  if (!weights.length) return [];
  const shares = weights.map((weight) => (sum.isZero() ? target.div(weights.length) : target.mul(weight).div(sum)));
  const floors = shares.map((share) => share.floor());
  let remaining = target.minus(floors.reduce<Decimal>((acc, value) => acc.plus(value), ZERO)).toNumber();
  const order = shares
    .map((share, index) => ({ index, rest: share.minus(floors[index]) }))
    .sort((a, b) => b.rest.comparedTo(a.rest) || a.index - b.index);
  for (const { index } of order) {
    if (remaining <= 0) break;
    floors[index] = floors[index].plus(1);
    remaining -= 1;
  }
  return floors.map((value) => value.div(100).toFixed(2));
}

/** Alguns ajustes chegam sem order_sn, mas citam o pedido no texto. */
export function findOrderSn(...texts: unknown[]) {
  for (const text of texts) {
    const match = String(text ?? "").match(/\b\d{6}[0-9A-Z]{8}\b/);
    if (match && /[A-Z]/.test(match[0])) return match[0];
  }
  return "";
}

export type WalletRow = {
  order_sn: string | null;
  amount: string | number;
  money_flow: string | null;
  status: string;
};

/** Soma, por pedido, o que realmente entrou/saiu da Carteira Shopee. */
export function walletTotalsByOrder(rows: WalletRow[]) {
  const totals = new Map<string, Decimal>();
  for (const row of rows) {
    if (!row.order_sn || String(row.status).toUpperCase() !== "COMPLETED") continue;
    const amount = (num(row.amount) ?? ZERO).abs();
    const flow = String(row.money_flow ?? "").toUpperCase();
    if (amount.isZero() || (flow !== "MONEY_IN" && flow !== "MONEY_OUT")) continue;
    const signed = flow === "MONEY_IN" ? amount : amount.neg();
    totals.set(row.order_sn, (totals.get(row.order_sn) ?? ZERO).plus(signed));
  }
  return totals;
}
