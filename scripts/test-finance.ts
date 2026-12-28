import Decimal from "decimal.js";
import { distributeTotal, findOrderSn, orderGross, orderNet, walletTotalsByOrder } from "../lib/shopee-finance";
import { calculateProductionUnit, calculateSale, calculateShopee } from "../lib/money";

function eq(actual: Decimal.Value, expected: string, label: string) {
  const got = new Decimal(actual).toFixed(2);
  if (got !== expected) throw new Error(`${label}: esperado ${expected}, recebido ${got}`);
}

const one = calculateShopee("100.00", "20", "5.00", 1);
eq(one.taxaPercentual, "20.00", "20% de uma unidade");
eq(one.taxaFixa, "5.00", "fixa de uma unidade");
eq(one.taxas, "25.00", "taxas de uma unidade");
eq(one.liquido, "75.00", "líquido de uma unidade");

const two = calculateShopee("100.00", "20", "5.00", 2);
eq(two.bruto, "200.00", "bruto de duas unidades");
eq(two.taxaPercentual, "40.00", "20% de duas unidades");
eq(two.taxaFixa, "10.00", "R$5 x 2 unidades");
eq(two.taxas, "50.00", "taxas de duas unidades");
eq(two.liquido, "150.00", "líquido de duas unidades");

// Arredondamento por unidade: 19,99 × 20% = 3,998 => 4,00 por unidade.
const three = calculateShopee("19.99", "20", "5", 3);
eq(three.bruto, "59.97", "bruto 3x19,99");
eq(three.taxaPercentual, "12.00", "percentual arredondado por unidade");
eq(three.taxaFixa, "15.00", "fixa 3 unidades");
eq(three.liquido, "32.97", "líquido 3 unidades");

const prod = calculateProductionUnit({
  filamentPricePerKg: "93",
  filamentGrams: "120",
  energyPricePerKwh: "1.50",
  printTimeHours: "5",
  printerPowerWatts: "300",
  packagingCost: "2",
});
eq(prod.filamentCost, "11.16", "filamento 120g");
eq(prod.energyCost, "2.25", "energia 5h 300W");
eq(prod.productionCost, "15.41", "produção unitária");

const sale = calculateSale("100", "20", "5", prod.productionCost, 2);
eq(sale.custo, "30.82", "produção duas unidades");
eq(sale.lucro, "119.18", "lucro duas unidades");

// Pedidos reais conferidos na Central do Vendedor em 28/12/2026.
// 261208CQ9VH7WY: 5 × 47,37 com cupom do vendedor de 33,16.
const coupon = { voucher_from_seller: 33.16, escrow_amount: 126.25 };
eq(orderGross("236.85", coupon), "203.69", "bruto com cupom do vendedor");
eq(orderNet(coupon)!, "126.25", "líquido com cupom");
const units = distributeTotal(Array(5).fill("47.37"), "203.69");
eq(units.reduce((sum, value) => sum.plus(value), new Decimal(0)), "203.69", "rateio fecha no centavo");

// 261202RNAK29QA: reembolso total com compensação posterior de 7,50.
for (const refund of [-15, 15]) {
  const refunded = { seller_return_refund: refund, escrow_amount: -0.49, order_adjustment: [{ amount: 7.5 }], total_adjustment_amount: 7.5 };
  eq(orderGross("15", refunded), "0.00", "bruto de reembolso total");
  eq(orderNet(refunded)!, "7.01", "líquido com compensação");
}

// 261213R2VPXV3U: sem desconto; taxas maiores que a estimativa.
eq(orderGross("39.47", { voucher_from_seller: 0, voucher_from_shopee: 5, escrow_amount: 22.09 }), "39.47", "cupom da Shopee não reduz o bruto");
eq(orderGross("39.47", null), "39.47", "sem liquidação usa o preço do pedido");
eq(orderNet({ escrow_amount: 22.09, total_adjustment_amount: 0 })!, "22.09", "sem ajuste");
if (orderNet({}) !== null) throw new Error("sem escrow_amount o líquido deve ficar indefinido");
eq(orderGross("60", { items: [{ activity_type: "bundle_deal", discounted_price: 54 }] }), "54.00", "leve mais por menos");
for (const total of ["0.00", "0.01", "100.00"]) {
  eq(distributeTotal(["10", "20", "0", "33.33"], total).reduce((sum, value) => sum.plus(value), new Decimal(0)), total, `rateio de ${total}`);
}

const walletTotals = walletTotalsByOrder([
  { order_sn: "A", amount: "0.49", money_flow: "MONEY_OUT", status: "COMPLETED" },
  { order_sn: "A", amount: "7.50", money_flow: "MONEY_IN", status: "COMPLETED" },
  { order_sn: "A", amount: "99", money_flow: "MONEY_IN", status: "PENDING" },
  { order_sn: null, amount: "154", money_flow: "MONEY_OUT", status: "COMPLETED" },
]);
eq(walletTotals.get("A")!, "7.01", "carteira soma liberação e ajuste");
if (findOrderSn("", "Ajuste do pedido 261202RNAK29QA") !== "261202RNAK29QA") throw new Error("pedido citado no texto");
if (findOrderSn("Protocolo 26120212345678") !== "") throw new Error("número comum não é pedido");

console.log("OK: bruto com cupom/reembolso, líquido com ajustes, rateio e conferência da carteira validados.");
console.log("OK: regra Shopee por unidade, arredondamento e custo de produção validados.");
