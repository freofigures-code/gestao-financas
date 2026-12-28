import "server-only";

import crypto from "node:crypto";
import Decimal from "decimal.js";
import { decryptSecret, encryptSecret } from "@/lib/crypto";
import { saveOrderStatuses, type ShopeeOrderStatusSource } from "@/lib/order-status";
import { distributeTotal, findOrderSn, orderGross, orderNet } from "@/lib/shopee-finance";
import { createAdminClient } from "@/lib/supabase/admin";

export const SHOPEE_HOST = "https://partner.shopeemobile.com";
export const SHOPEE_AUTH_PATH = "/api/v2/shop/auth_partner";
const SHOPEE_TOKEN_PATH = "/api/v2/auth/token/get";
const SHOPEE_REFRESH_PATH = "/api/v2/auth/access_token/get";
const SHOPEE_ORDER_LIST_PATH = "/api/v2/order/get_order_list";
const SHOPEE_ORDER_DETAIL_PATH = "/api/v2/order/get_order_detail";
const SHOPEE_ESCROW_PATH = "/api/v2/payment/get_escrow_detail";
const SHOPEE_WALLET_TX_PATH = "/api/v2/payment/get_wallet_transaction_list";
const MAX_LIST_PAGES_PER_WINDOW = 500;
const ORDER_DETAIL_BATCH = 50;
const ESCROW_CONCURRENCY = 5;
const LIST_PAGE_SIZE = 100;
const WINDOW_SECONDS = 14 * 24 * 60 * 60;

type SaleStatus = "pending" | "paid" | "cancelled" | "refunded";
export type ShopeeConfig = {
  partnerId: string;
  partnerKey: string;
  shopId?: string;
  accessToken?: string;
  refreshToken?: string;
  accessTokenExpiresAt?: number;
  lastSyncAt?: number;
  lastWalletSyncAt?: number;
};

type ShopeeOrderItem = {
  item_id?: number | string;
  item_name?: string;
  item_sku?: string;
  model_id?: number | string;
  model_name?: string;
  model_sku?: string;
  model_quantity_purchased?: number;
  model_original_price?: number | string;
  model_discounted_price?: number | string;
};

type ShopeeOrder = ShopeeOrderStatusSource & {
  total_amount?: number | string;
  item_list?: ShopeeOrderItem[];
};

type IngestSale = {
  order_sn: string;
  sold_at: string;
  status: SaleStatus;
  items: Array<{
    sku: string;
    product: string;
    variant: string;
    quantity: number;
    unit_gross: string;
  }>;
};

type ErrorLike = {
  message?: unknown;
  details?: unknown;
  hint?: unknown;
  code?: unknown;
};

export function describeError(error: unknown, fallback = "Erro desconhecido") {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();

  if (error && typeof error === "object") {
    const value = error as ErrorLike;
    const parts = [
      typeof value.message === "string" && value.message.trim() ? value.message.trim() : "",
      typeof value.details === "string" && value.details.trim() ? `details: ${value.details.trim()}` : "",
      typeof value.hint === "string" && value.hint.trim() ? `hint: ${value.hint.trim()}` : "",
      typeof value.code === "string" && value.code.trim() ? `code: ${value.code.trim()}` : "",
    ].filter(Boolean);
    if (parts.length) return parts.join(" | ");
  }

  return fallback;
}

export function throwSupabaseError(context: string, error: unknown): never {
  throw new Error(`[${context}] ${describeError(error, "Erro desconhecido retornado pelo Supabase")}`);
}

export function signPublic(partnerId: string, partnerKey: string, path: string, timestamp: number) {
  const base = `${partnerId}${path}${timestamp}`;
  return crypto.createHmac("sha256", partnerKey).update(base).digest("hex");
}

function signShop(config: ShopeeConfig, path: string, timestamp: number) {
  if (!config.accessToken || !config.shopId) throw new Error("Shopee não autorizada");
  const base = `${config.partnerId}${path}${timestamp}${config.accessToken}${config.shopId}`;
  return crypto.createHmac("sha256", config.partnerKey).update(base).digest("hex");
}

function parseShopeeConfig(ciphertext: string | null | undefined): ShopeeConfig | null {
  if (!ciphertext) return null;
  try {
    const parsed = JSON.parse(decryptSecret(ciphertext)) as Partial<ShopeeConfig>;
    if (!parsed.partnerId || !parsed.partnerKey) return null;
    return {
      partnerId: String(parsed.partnerId),
      partnerKey: String(parsed.partnerKey),
      shopId: parsed.shopId ? String(parsed.shopId) : undefined,
      accessToken: parsed.accessToken ? String(parsed.accessToken) : undefined,
      refreshToken: parsed.refreshToken ? String(parsed.refreshToken) : undefined,
      accessTokenExpiresAt: Number.isFinite(parsed.accessTokenExpiresAt) ? Number(parsed.accessTokenExpiresAt) : undefined,
      lastSyncAt: Number.isFinite(parsed.lastSyncAt) ? Number(parsed.lastSyncAt) : undefined,
      lastWalletSyncAt: Number.isFinite(parsed.lastWalletSyncAt) ? Number(parsed.lastWalletSyncAt) : undefined,
    };
  } catch {
    return null;
  }
}

export async function readShopeeConfig(userId: string): Promise<ShopeeConfig | null> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("integration_settings")
    .select("shopee_api_key_ciphertext")
    .eq("user_id", userId)
    .single();
  if (error) throwSupabaseError("readShopeeConfig", error);
  return parseShopeeConfig(data?.shopee_api_key_ciphertext);
}

export async function writeShopeeConfig(userId: string, config: ShopeeConfig | null) {
  const admin = createAdminClient();
  const { error } = await admin
    .from("integration_settings")
    .update({ shopee_api_key_ciphertext: config ? encryptSecret(JSON.stringify(config)) : null })
    .eq("user_id", userId);
  if (error) throwSupabaseError("writeShopeeConfig", error);
}

async function shopeeJson(url: string, init?: RequestInit) {
  const response = await fetch(url, { ...init, cache: "no-store" });
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Shopee HTTP ${response.status}`);
  if (!body || typeof body !== "object") throw new Error("Resposta inválida da Shopee");
  const apiError = typeof body.error === "string" ? body.error.trim() : "";
  if (apiError) {
    const message = typeof body.message === "string" && body.message.trim() ? `: ${body.message.trim()}` : "";
    throw new Error(`${apiError}${message}`);
  }
  return body as Record<string, unknown>;
}

export async function exchangeShopeeCode(config: ShopeeConfig, code: string, shopId: string) {
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = signPublic(config.partnerId, config.partnerKey, SHOPEE_TOKEN_PATH, timestamp);
  const url = new URL(`${SHOPEE_HOST}${SHOPEE_TOKEN_PATH}`);
  url.searchParams.set("partner_id", config.partnerId);
  url.searchParams.set("timestamp", String(timestamp));
  url.searchParams.set("sign", sign);

  const body = await shopeeJson(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code,
      partner_id: Number(config.partnerId),
      shop_id: Number(shopId),
    }),
  });

  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  const expireIn = Number(body.expire_in);
  if (!accessToken || !refreshToken || !Number.isFinite(expireIn) || expireIn <= 0) {
    throw new Error("Shopee não retornou access_token/refresh_token válidos");
  }

  return {
    ...config,
    shopId,
    accessToken,
    refreshToken,
    accessTokenExpiresAt: Date.now() + expireIn * 1000,
  } satisfies ShopeeConfig;
}

const locks = globalThis as typeof globalThis & { __freoLocks?: Map<string, Promise<unknown>> };

/** Uma execução por vez para cada chave. Fica no globalThis porque o Next carrega este módulo em pacotes separados. */
export function runOnce<T>(key: string, task: () => Promise<T>): Promise<T> {
  const running = (locks.__freoLocks ??= new Map());
  const current = running.get(key);
  if (current) return current as Promise<T>;
  const promise = task().finally(() => running.delete(key));
  running.set(key, promise);
  return promise;
}

/** O refresh_token da Shopee só vale uma vez: chamadas simultâneas compartilham a mesma renovação. */
export function refreshShopeeToken(userId: string, config: ShopeeConfig) {
  return runOnce(`token:${userId}`, () => renewShopeeToken(userId, config));
}

async function renewShopeeToken(userId: string, config: ShopeeConfig) {
  const stillValid =
    config.accessToken &&
    config.accessTokenExpiresAt &&
    config.accessTokenExpiresAt > Date.now() + 5 * 60 * 1000;
  if (stillValid) return config;
  if (!config.shopId || !config.refreshToken) throw new Error("Reconecte a Shopee para renovar a autorização");

  const timestamp = Math.floor(Date.now() / 1000);
  const sign = signPublic(config.partnerId, config.partnerKey, SHOPEE_REFRESH_PATH, timestamp);
  const url = new URL(`${SHOPEE_HOST}${SHOPEE_REFRESH_PATH}`);
  url.searchParams.set("partner_id", config.partnerId);
  url.searchParams.set("timestamp", String(timestamp));
  url.searchParams.set("sign", sign);

  const body = await shopeeJson(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      partner_id: Number(config.partnerId),
      shop_id: Number(config.shopId),
      refresh_token: config.refreshToken,
    }),
  });

  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  const expireIn = Number(body.expire_in);
  if (!accessToken || !refreshToken || !Number.isFinite(expireIn) || expireIn <= 0) {
    throw new Error("Falha ao renovar o token da Shopee");
  }

  const next: ShopeeConfig = {
    ...config,
    accessToken,
    refreshToken,
    accessTokenExpiresAt: Date.now() + expireIn * 1000,
  };
  await writeShopeeConfig(userId, next);
  return next;
}

async function shopeeGet(config: ShopeeConfig, path: string, params: Record<string, string | string[]>) {
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = signShop(config, path, timestamp);
  const url = new URL(`${SHOPEE_HOST}${path}`);
  url.searchParams.set("partner_id", config.partnerId);
  url.searchParams.set("timestamp", String(timestamp));
  url.searchParams.set("sign", sign);
  url.searchParams.set("access_token", config.accessToken!);
  url.searchParams.set("shop_id", config.shopId!);
  for (const [key, value] of Object.entries(params)) {
    if (Array.isArray(value)) value.forEach((item) => url.searchParams.append(key, item));
    else url.searchParams.set(key, value);
  }
  return shopeeJson(url.toString());
}

async function shopeePost(config: ShopeeConfig, path: string, payload: Record<string, unknown>) {
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = signShop(config, path, timestamp);
  const url = new URL(`${SHOPEE_HOST}${path}`);
  url.searchParams.set("partner_id", config.partnerId);
  url.searchParams.set("timestamp", String(timestamp));
  url.searchParams.set("sign", sign);
  url.searchParams.set("access_token", config.accessToken!);
  url.searchParams.set("shop_id", config.shopId!);
  return shopeeJson(url.toString(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}

export function saoPauloMidnightUnix(year: number, month: number, day: number) {
  const desiredAsUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  let guess = desiredAsUtc;
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(guess)).map((part) => [part.type, part.value]));
    const representedAsUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    const offset = representedAsUtc - guess;
    guess = desiredAsUtc - offset;
  }
  return Math.floor(guess / 1000);
}

function saoPauloDateFromUnix(timestamp: number) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) throw new Error("Pedido Shopee sem data válida");
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp * 1000));
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

export function mapShopeeStatus(status: string): SaleStatus {
  const normalized = status.trim().toUpperCase();
  if (normalized === "UNPAID" || normalized === "IN_CANCEL" || normalized === "TO_RETURN" || normalized === "PENDING") return "pending";
  if (normalized === "CANCELLED") return "cancelled";
  if (
    normalized === "READY_TO_SHIP" ||
    normalized === "INVOICE_PENDING" ||
    normalized === "PROCESSED" ||
    normalized === "RETRY_SHIP" ||
    normalized === "SHIPPED" ||
    normalized === "TO_CONFIRM_RECEIVE" ||
    normalized === "COMPLETED"
  ) {
    return "paid";
  }
  throw new Error(`Status Shopee não reconhecido: ${status}`);
}

function toMoney(value: unknown, field: string) {
  try {
    const decimal = new Decimal(String(value));
    if (!decimal.isFinite() || decimal.isNegative()) throw new Error();
    return decimal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  } catch {
    throw new Error(`${field} inválido retornado pela Shopee`);
  }
}

function toIngestSale(order: ShopeeOrder, income: Record<string, unknown> | null): IngestSale {
  const orderSn = String(order.order_sn ?? "").trim();
  const orderStatus = String(order.order_status ?? "").trim();
  if (!orderSn) throw new Error("Pedido Shopee sem Order SN");
  if (!orderStatus) throw new Error(`Pedido ${orderSn} sem status`);
  if (!Array.isArray(order.item_list) || order.item_list.length === 0) {
    throw new Error(`Pedido ${orderSn} sem item_list`);
  }

  const dateSource = Number(order.pay_time || order.create_time || order.update_time || 0);
  const units: Array<{
    sku: string;
    product: string;
    variant: string;
    basePrice: Decimal;
  }> = [];

  order.item_list.forEach((item, index) => {
    const product = String(item.item_name ?? "").trim();
    if (!product) throw new Error(`Pedido ${orderSn}: item ${index + 1} sem nome`);
    const quantity = Number(item.model_quantity_purchased);
    if (!Number.isInteger(quantity) || quantity <= 0) {
      throw new Error(`Pedido ${orderSn}: quantidade inválida no item ${index + 1}`);
    }
    const rawPrice = item.model_discounted_price ?? item.model_original_price;
    const basePrice = new Decimal(toMoney(rawPrice, `Preço do pedido ${orderSn}`));
    const sku =
      String(item.model_sku ?? "").trim() ||
      String(item.item_sku ?? "").trim() ||
      `SHOPEE-${String(item.item_id ?? "0")}-${String(item.model_id ?? "0")}`;
    const variant = String(item.model_name ?? "").trim() || "Padrão";

    for (let unit = 0; unit < quantity; unit += 1) {
      units.push({ sku, product, variant, basePrice });
    }
  });

  if (units.length === 0) throw new Error(`Pedido ${orderSn} sem unidades válidas`);

  // O bruto é o "Subtotal dos Produtos" da Shopee (sem frete, já sem cupom do vendedor e reembolso).
  // Cada unidade é enviada separadamente e o rateio fecha exatamente no total do pedido.
  const listTotal = units.reduce((sum, unit) => sum.plus(unit.basePrice), new Decimal(0));
  const unitGross = distributeTotal(units.map((unit) => unit.basePrice), orderGross(listTotal, income));

  return {
    order_sn: orderSn,
    sold_at: saoPauloDateFromUnix(dateSource),
    status: mapShopeeStatus(orderStatus),
    items: units.map((unit, index) => ({
      sku: unit.sku,
      product: unit.product,
      variant: unit.variant,
      quantity: 1,
      unit_gross: unitGross[index],
    })),
  };
}

async function collectOrderSns(config: ShopeeConfig, timeRangeField: "create_time" | "update_time", from: number, to: number) {
  const result = new Set<string>();
  let cursor = "";

  for (let page = 0; page < MAX_LIST_PAGES_PER_WINDOW; page += 1) {
    const body = await shopeeGet(config, SHOPEE_ORDER_LIST_PATH, {
      time_range_field: timeRangeField,
      time_from: String(from),
      time_to: String(to),
      page_size: String(LIST_PAGE_SIZE),
      ...(cursor ? { cursor } : {}),
    });
    const response = body.response && typeof body.response === "object" ? (body.response as Record<string, unknown>) : null;
    if (!response) throw new Error("Resposta de get_order_list sem response");
    const orderList = Array.isArray(response.order_list) ? response.order_list : [];
    for (const entry of orderList) {
      if (!entry || typeof entry !== "object") continue;
      const orderSn = String((entry as Record<string, unknown>).order_sn ?? "").trim();
      if (orderSn) result.add(orderSn);
    }
    const more = response.more === true;
    const nextCursor = typeof response.next_cursor === "string" ? response.next_cursor : "";
    if (!more) return [...result];
    if (!nextCursor || nextCursor === cursor) throw new Error("Paginação inválida retornada pela Shopee");
    cursor = nextCursor;
  }
  throw new Error("Limite de segurança de paginação da Shopee atingido");
}

type OrderSyncResult = { imported: number; reconciled: number; forecast: number; orderSns: string[]; warnings: string[] };

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchOrderIncome(config: ShopeeConfig, orderSn: string) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const body = await shopeeGet(config, SHOPEE_ESCROW_PATH, { order_sn: orderSn });
      const response = body.response && typeof body.response === "object" ? body.response as Record<string, unknown> : null;
      const income = response?.order_income;
      if (!income || typeof income !== "object") throw new Error("liquidação sem order_income");
      return income as Record<string, unknown>;
    } catch (error) {
      if (attempt >= 2) throw error;
      await wait(500 * (attempt + 1));
    }
  }
}

async function fetchIncomes(config: ShopeeConfig, orderSns: string[], warnings: string[]) {
  const incomes = new Map<string, Record<string, unknown>>();
  for (let i = 0; i < orderSns.length; i += ESCROW_CONCURRENCY) {
    await Promise.all(orderSns.slice(i, i + ESCROW_CONCURRENCY).map(async (orderSn) => {
      try {
        incomes.set(orderSn, await fetchOrderIncome(config, orderSn));
      } catch (error) {
        warnings.push(`Pedido ${orderSn} sem liquidação da Shopee (${describeError(error)})`);
      }
    }));
  }
  if (orderSns.length > 0 && incomes.size === 0) {
    throw new Error(`A Shopee não devolveu nenhuma liquidação. ${warnings[0] ?? ""}`.trim());
  }
  return incomes;
}

export async function ingestOrderSns(userId: string, config: ShopeeConfig, orderSns: string[]): Promise<OrderSyncResult> {
  const result: OrderSyncResult = { imported: 0, reconciled: 0, forecast: 0, orderSns: [], warnings: [] };
  const admin = createAdminClient();

  for (let i = 0; i < orderSns.length; i += ORDER_DETAIL_BATCH) {
    const batch = orderSns.slice(i, i + ORDER_DETAIL_BATCH);
    const body = await shopeeGet(config, SHOPEE_ORDER_DETAIL_PATH, {
      order_sn_list: batch.join(","),
      response_optional_fields: "item_list,pay_time,total_amount,pickup_done_time",
    });
    const response = body.response && typeof body.response === "object" ? (body.response as Record<string, unknown>) : null;
    if (!response || !Array.isArray(response.order_list)) throw new Error("Resposta de get_order_detail sem order_list");
    const orders = response.order_list as ShopeeOrder[];
    if (orders.length === 0) continue;

    await saveOrderStatuses(admin, userId, orders);

    // Toda venda paga usa a liquidação da própria Shopee; a regra 20% + fixa vira apenas reserva.
    const paidSns = orders
      .filter((order) => mapShopeeStatus(String(order.order_status ?? "")) === "paid")
      .map((order) => String(order.order_sn ?? "").trim());
    const incomes = await fetchIncomes(config, paidSns, result.warnings);

    const sales = orders.map((order) => toIngestSale(order, incomes.get(String(order.order_sn ?? "").trim()) ?? null));
    const { data, error } = await admin.rpc("ingest_sales_batch", { p_user_id: userId, p_sales: sales, p_source: "integration" });
    if (error) throwSupabaseError("ingest_sales_batch", error);
    result.imported += Number(data ?? sales.length);
    result.orderSns.push(...sales.map((sale) => sale.order_sn));

    for (const order of orders) {
      const orderSn = String(order.order_sn ?? "").trim();
      const income = incomes.get(orderSn);
      if (!income) continue;
      const net = orderNet(income);
      if (net === null) {
        result.warnings.push(`Pedido ${orderSn} sem renda informada pela Shopee`);
        continue;
      }
      const { error: escrowError } = await admin.rpc("apply_shopee_escrow", {
        p_user_id: userId,
        p_order_sn: orderSn,
        p_actual_net: net.toFixed(2),
        p_commission: optionalMoney(income.net_commission_fee) ?? optionalMoney(income.commission_fee) ?? "0.00",
        p_service: optionalMoney(income.net_service_fee) ?? optionalMoney(income.service_fee) ?? "0.00",
        p_transaction: optionalMoney(income.seller_transaction_fee) ?? "0.00",
        p_reconciled_at: new Date().toISOString(),
      });
      if (escrowError) throwSupabaseError("apply_shopee_escrow", escrowError);

      if (String(order.order_status ?? "").trim().toUpperCase() === "COMPLETED") {
        result.reconciled += 1;
      } else {
        // Antes de concluir, o valor é uma previsão da Shopee e ainda pode mudar:
        // sem data de conciliação, o painel mostra "Previsto" em vez de "Real".
        const { error: forecastError } = await admin
          .from("sales")
          .update({ shopee_reconciled_at: null })
          .eq("user_id", userId)
          .eq("order_sn", orderSn);
        if (forecastError) throwSupabaseError("previsão do pedido", forecastError);
        result.forecast += 1;
      }
    }
  }

  return result;
}

export async function syncRange(userId: string, config: ShopeeConfig, from: number, to: number, field: "create_time" | "update_time") {
  const sns = new Set<string>();
  for (let cursorFrom = from; cursorFrom <= to; cursorFrom += WINDOW_SECONDS) {
    const cursorTo = Math.min(to, cursorFrom + WINDOW_SECONDS - 1);
    (await collectOrderSns(config, field, cursorFrom, cursorTo)).forEach((sn) => sns.add(sn));
  }
  return ingestOrderSns(userId, config, [...sns]);
}

/** Pedidos com movimento na carteira (liberação, ajuste, compensação) são relidos para captar mudanças tardias. */
export async function refreshWalletOrders(userId: string, config: ShopeeConfig, orders: OrderSyncResult, walletOrderSns: string[]) {
  const done = new Set(orders.orderSns);
  const pending = walletOrderSns.filter((orderSn) => !done.has(orderSn));
  if (pending.length === 0) return orders;
  const extra = await ingestOrderSns(userId, config, pending);
  return {
    imported: orders.imported + extra.imported,
    reconciled: orders.reconciled + extra.reconciled,
    forecast: orders.forecast + extra.forecast,
    orderSns: [...orders.orderSns, ...extra.orderSns],
    warnings: [...orders.warnings, ...extra.warnings],
  } satisfies OrderSyncResult;
}

/**
 * Converte Pix enviado da carteira em transferência para o banco. Corrige também o histórico:
 * versões anteriores gravavam esses saques como despesa e derrubavam o resultado do negócio.
 */
export async function normalizePixWithdrawals(userId: string) {
  const admin = createAdminClient();
  const { data: rows, error } = await admin
    .from("cash_movements")
    .select("id,occurred_at,direction,amount,source_key,metadata")
    .eq("user_id", userId)
    .eq("source_type", "shopee_wallet")
    .neq("movement_kind", "transfer")
    .like("metadata->>transaction_type", "PIX_TRANSFER_SEND_%")
    .limit(1000);
  if (error) throwSupabaseError("saques via Pix", error);
  if (!rows?.length) return 0;

  const { data: bank, error: bankError } = await admin
    .from("cash_accounts")
    .select("id")
    .eq("user_id", userId)
    .eq("kind", "bank")
    .eq("active", true)
    .order("created_at")
    .limit(1)
    .maybeSingle();
  if (bankError) throwSupabaseError("conta bancária", bankError);

  for (const row of rows) {
    const returned = row.direction === "in";
    const description = returned ? "Saque Shopee via Pix devolvido" : "Saque Shopee via Pix";
    if (bank) {
      // Mesma chave-base do movimento da carteira: ao ressincronizar, a RPC remove os dois lados juntos.
      const { error: mirrorError } = await admin.from("cash_movements").upsert({
        user_id: userId,
        account_id: bank.id,
        occurred_at: row.occurred_at,
        direction: returned ? "out" : "in",
        amount: row.amount,
        movement_kind: "transfer",
        affects_result: false,
        source_type: "shopee_withdrawal",
        source_key: `${row.source_key}:bank`,
        description,
        metadata: row.metadata ?? {},
      }, { onConflict: "user_id,source_type,source_key,account_id,direction" });
      if (mirrorError) throwSupabaseError("saque via Pix no banco", mirrorError);
    }
    const { error: updateError } = await admin
      .from("cash_movements")
      .update({ movement_kind: "transfer", affects_result: false, description })
      .eq("id", row.id)
      .eq("user_id", userId);
    if (updateError) throwSupabaseError("saque via Pix na carteira", updateError);
  }
  return rows.length;
}

function signedMoney(value: unknown, field: string) {
  try {
    const decimal = new Decimal(String(value ?? 0));
    if (!decimal.isFinite()) throw new Error();
    return decimal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  } catch {
    throw new Error(`${field} inválido retornado pela Shopee`);
  }
}

function optionalMoney(value: unknown) {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  try {
    const decimal = new Decimal(String(value));
    return decimal.isFinite() ? decimal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2) : null;
  } catch {
    return null;
  }
}

export async function syncWalletRange(userId: string, config: ShopeeConfig, from: number, to: number) {
  const admin = createAdminClient();
  let processed = 0;
  let completed = 0;
  let appliedToCash = 0;
  let orderIncomeCount = 0;
  let orderIncomeTotal = new Decimal(0);
  let latestBalance: string | null = null;
  let latestBalanceCreateTime = 0;
  const walletOrderSns = new Set<string>();
  const warnings: string[] = [];
  let cursorFrom = from;

  function withdrawalPriority(raw: Record<string, unknown>) {
    const type = String(raw.transaction_type ?? "").trim().toUpperCase();
    if (type === "201" || type === "WITHDRAWAL_CREATED" || type === "WITHDRAW_CREATED") return 0;
    if (
      type === "202" ||
      type === "203" ||
      type === "WITHDRAWAL_COMPLETED" ||
      type === "WITHDRAW_COMPLETED" ||
      type === "WITHDRAWAL_CANCELLED" ||
      type === "WITHDRAWAL_CANCELED" ||
      type === "WITHDRAW_CANCELLED" ||
      type === "WITHDRAW_CANCELED"
    ) return 2;
    return 1;
  }

  while (cursorFrom <= to) {
    const cursorTo = Math.min(to, cursorFrom + WINDOW_SECONDS - 1);
    const windowTransactions: Record<string, unknown>[] = [];
    let paginationOffset = 0;

    for (let page = 0; page < MAX_LIST_PAGES_PER_WINDOW; page += 1) {
      const body = await shopeePost(config, SHOPEE_WALLET_TX_PATH, {
        // Na API da Shopee este campo é o índice inicial/offset e começa em 0.
        page_no: paginationOffset,
        page_size: 100,
        create_time_from: cursorFrom,
        create_time_to: cursorTo,
      });

      const response = body.response && typeof body.response === "object"
        ? body.response as Record<string, unknown>
        : null;
      if (!response) throw new Error("Resposta de get_wallet_transaction_list sem response");

      const transactions = Array.isArray(response.transaction_list)
        ? response.transaction_list.filter(
            (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object",
          )
        : [];

      windowTransactions.push(...transactions);

      if (response.more !== true) break;

      if (transactions.length === 0) {
        throw new Error(
          `Shopee informou more=true sem retornar transações (offset=${paginationOffset}).`,
        );
      }

      // page_no é offset, não número sequencial de página.
      paginationOffset += transactions.length;

      if (page === MAX_LIST_PAGES_PER_WINDOW - 1) {
        throw new Error("Limite de paginação da carteira Shopee atingido");
      }
    }

    // A Shopee pode devolver a carteira do mais novo para o mais antigo.
    // Processamos cronologicamente para que WITHDRAWAL_CREATED (201) exista no
    // banco antes de WITHDRAWAL_COMPLETED/CANCELLED (202/203), que pode vir amount=0.
    windowTransactions.sort((left, right) => {
      const leftTime = Number(left.create_time) || 0;
      const rightTime = Number(right.create_time) || 0;
      if (leftTime !== rightTime) return leftTime - rightTime;
      return withdrawalPriority(left) - withdrawalPriority(right);
    });

    const seenKeys = new Set<string>();

    for (const tx of windowTransactions) {
      const createTime = Number(tx.create_time);
      if (!Number.isFinite(createTime) || createTime <= 0) {
        throw new Error("Transação Shopee sem create_time válido");
      }

      const transactionType = String(tx.transaction_type ?? "").trim();
      const status = String(tx.status ?? "").trim();
      if (!transactionType || !status) throw new Error("Transação Shopee sem status/tipo");

      const withdrawalId = tx.withdrawal_id == null ? "" : String(tx.withdrawal_id);
      const rootWithdrawalId = tx.root_withdrawal_id == null ? "" : String(tx.root_withdrawal_id);
      const originalOrderSn = String(tx.order_sn ?? "").trim();
      const orderSn = originalOrderSn || findOrderSn(tx.txn_title, tx.description, tx.reason);
      const refundSn = String(tx.refund_sn ?? "").trim();
      const amount = signedMoney(tx.amount, "Valor da transação da carteira");
      const currentBalance = optionalMoney(tx.current_balance);
      const transactionFee = optionalMoney(tx.transaction_fee) ?? "0.00";
      const moneyFlow = String(tx.money_flow ?? "").trim();
      const tabType = String(tx.transaction_tab_type ?? "").trim();
      const description = String(
        tx.txn_title ?? tx.description ?? tx.reason ?? "Movimento Carteira Shopee",
      ).trim();

      const externalKey = crypto.createHash("sha256").update([
        config.shopId,
        createTime,
        transactionType,
        withdrawalId,
        rootWithdrawalId,
        originalOrderSn,
        refundSn,
        amount,
        transactionFee,
        moneyFlow,
        tabType,
        description,
      ].join("|")).digest("hex");

      // Proteção contra qualquer sobreposição inesperada da paginação da Shopee.
      if (seenKeys.has(externalKey)) continue;
      seenKeys.add(externalKey);

      const { data: recorded, error } = await admin.rpc("record_shopee_wallet_transaction", {
        p_user_id: userId,
        p_shop_id: config.shopId!,
        p_external_key: externalKey,
        p_status: status,
        p_transaction_type: transactionType,
        p_money_flow: moneyFlow || null,
        p_amount: amount,
        p_current_balance: currentBalance,
        p_transaction_fee: transactionFee,
        p_occurred_at: saoPauloDateFromUnix(createTime),
        p_create_time: createTime,
        p_order_sn: orderSn || null,
        p_refund_sn: refundSn || null,
        p_withdrawal_id: withdrawalId || null,
        p_root_withdrawal_id: rootWithdrawalId || null,
        p_transaction_tab_type: tabType || null,
        p_description: description,
        p_raw: tx,
      });
      if (error) throwSupabaseError("record_shopee_wallet_transaction", error);

      processed += 1;

      const normalizedStatus = status.toUpperCase();
      const normalizedFlow = moneyFlow.toUpperCase();
      const normalizedType = transactionType.toUpperCase();
      const normalizedTab = tabType.toLowerCase();
      const amountDecimal = new Decimal(amount);

      if (normalizedStatus === "COMPLETED") completed += 1;
      if (recorded === true) appliedToCash += 1;
      if (orderSn && normalizedStatus === "COMPLETED") walletOrderSns.add(orderSn);

      const isOrderIncome =
        normalizedStatus === "COMPLETED" &&
        normalizedFlow === "MONEY_IN" &&
        amountDecimal.greaterThan(0) &&
        (
          normalizedTab === "wallet_order_income" ||
          normalizedType === "101" ||
          normalizedType === "ESCROW_VERIFIED_ADD"
        );

      if (isOrderIncome) {
        orderIncomeCount += 1;
        orderIncomeTotal = orderIncomeTotal.plus(amountDecimal.abs());
      }

      if (currentBalance !== null && createTime >= latestBalanceCreateTime) {
        latestBalanceCreateTime = createTime;
        latestBalance = currentBalance;
      }

      // Valor zero é apenas aviso de etapa (ex.: PIX_TRANSFER_SEND_COMPLETED) e não movimenta dinheiro.
      // Um movimento com valor que não virou caixa é avisado, mas nunca interrompe os demais.
      if (
        normalizedStatus === "COMPLETED" &&
        (normalizedFlow === "MONEY_IN" || normalizedFlow === "MONEY_OUT") &&
        recorded !== true &&
        !amountDecimal.isZero()
      ) {
        warnings.push(`Movimento ${transactionType} de R$ ${amount.replace(".", ",")} não entrou no caixa`);
      }
    }

    cursorFrom = cursorTo + 1;
  }

  return {
    processed,
    completed,
    appliedToCash,
    orderIncomeCount,
    orderIncomeTotal: orderIncomeTotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
    latestBalance,
    orderSns: [...walletOrderSns],
    warnings,
  };
}

export function syncMessage(prefix: string, orders: OrderSyncResult, wallet: Awaited<ReturnType<typeof syncWalletRange>>) {
  const warnings = [...wallet.warnings, ...orders.warnings];
  const summary = `${prefix}: ${orders.imported} pedido(s) atualizados, ${orders.reconciled} com valor real e ${orders.forecast} com previsão da Shopee. Carteira: ${wallet.orderIncomeCount} liberação(ões) somando R$ ${wallet.orderIncomeTotal.replace(".", ",")}; saldo R$ ${(wallet.latestBalance ?? "0.00").replace(".", ",")}.`;
  if (warnings.length === 0) return summary;
  const shown = warnings.slice(0, 5).join("; ");
  return `${summary} Atenção, ${warnings.length} aviso(s): ${shown}${warnings.length > 5 ? "; ..." : ""}.`;
}


async function readyConfig(userId: string) {
  const config = await readShopeeConfig(userId);
  if (!config?.shopId || !config.refreshToken) throw new Error("Conecte a Shopee em Configurações.");
  return refreshShopeeToken(userId, config);
}

/** Sincronização completa do botão "Sincronizar pedidos + financeiro", usada também pela rotina automática. */
export function syncRecentShopeeData(userId: string) {
  return runOnce(`finance:${userId}`, async () => {
    const config = await readyConfig(userId);
    const now = Math.floor(Date.now() / 1000);
    const [year, month] = saoPauloDateFromUnix(now).split("-").map(Number);
    const firstDayThisMonth = saoPauloMidnightUnix(year, month, 1);
    const ordersFrom = config.lastSyncAt ? Math.max(0, Math.floor(config.lastSyncAt / 1000) - 3600) : firstDayThisMonth;

    let orders = await syncRange(userId, config, ordersFrom, now, "update_time");
    // A carteira é relida desde o dia 1º: a gravação é idempotente e repara falhas anteriores.
    // Nos primeiros dias, inclui o fim do mês passado para não perder movimentos da virada.
    const wallet = await syncWalletRange(userId, config, Math.min(firstDayThisMonth, now - 3 * 24 * 60 * 60), now);
    await normalizePixWithdrawals(userId);
    orders = await refreshWalletOrders(userId, config, orders, wallet.orderSns.filter(Boolean));
    // Relê a configuração: o token pode ter sido renovado durante a sincronização.
    const latest = (await readShopeeConfig(userId)) ?? config;
    await writeShopeeConfig(userId, { ...latest, lastSyncAt: now * 1000, lastWalletSyncAt: now * 1000 });
    return syncMessage("Shopee sincronizada", orders, wallet);
  });
}

const OPEN_ORDERS_FIRST_WINDOW = 15 * 24 * 60 * 60;

/**
 * Atualização leve para a tela de produção: lê só os pedidos que mudaram desde a última vez,
 * grava prazo e situação de envio, e importa apenas vendas novas ou que mudaram de status.
 */
export async function refreshProductionOrders(userId: string, lastSyncedAt: number | null) {
  const config = await readyConfig(userId);
  const admin = createAdminClient();
  const now = Math.floor(Date.now() / 1000);
  const from = lastSyncedAt ? Math.floor(lastSyncedAt / 1000) - 600 : now - OPEN_ORDERS_FIRST_WINDOW;

  const sns = new Set<string>();
  for (let start = from; start <= now; start += WINDOW_SECONDS) {
    const end = Math.min(now, start + WINDOW_SECONDS - 1);
    (await collectOrderSns(config, "update_time", start, end)).forEach((sn) => sns.add(sn));
  }

  const changed: string[] = [];
  const all = [...sns];
  for (let i = 0; i < all.length; i += ORDER_DETAIL_BATCH) {
    const batch = all.slice(i, i + ORDER_DETAIL_BATCH);
    const body = await shopeeGet(config, SHOPEE_ORDER_DETAIL_PATH, {
      order_sn_list: batch.join(","),
      response_optional_fields: "pay_time,pickup_done_time",
    });
    const response = body.response && typeof body.response === "object" ? (body.response as Record<string, unknown>) : null;
    const orders = (Array.isArray(response?.order_list) ? response.order_list : []) as ShopeeOrder[];
    await saveOrderStatuses(admin, userId, orders);

    const { data: known, error } = await admin.from("sales").select("order_sn,status").eq("user_id", userId).in("order_sn", batch);
    if (error) throwSupabaseError("pedidos conhecidos", error);
    const statusBySn = new Map((known ?? []).map((sale) => [sale.order_sn as string, sale.status as string]));
    for (const order of orders) {
      const sn = String(order.order_sn ?? "");
      if (statusBySn.get(sn) !== mapShopeeStatus(String(order.order_status ?? ""))) changed.push(sn);
    }
  }
  if (changed.length > 0) await ingestOrderSns(userId, config, changed);
  return { checked: all.length, imported: changed.length, syncedAt: new Date(now * 1000).toISOString() };
}

/** Atualiza os pedidos se a última leitura passou de `maxAgeMs`. Devolve o horário da leitura válida. */
export async function refreshOrdersIfStale(userId: string, maxAgeMs: number) {
  const admin = createAdminClient();
  const { data, error } = await admin.from("stock_settings").select("orders_synced_at").eq("user_id", userId).maybeSingle();
  if (error) throwSupabaseError("última leitura de pedidos", error);
  const last = data?.orders_synced_at ? Date.parse(data.orders_synced_at) : null;
  if (last && Date.now() - last < maxAgeMs) return data!.orders_synced_at as string;
  return runOnce(`orders:${userId}`, async () => {
    const { syncedAt } = await refreshProductionOrders(userId, last);
    const saved = await admin.from("stock_settings").upsert({ user_id: userId, orders_synced_at: syncedAt });
    if (saved.error) throwSupabaseError("última leitura de pedidos", saved.error);
    return syncedAt;
  });
}
