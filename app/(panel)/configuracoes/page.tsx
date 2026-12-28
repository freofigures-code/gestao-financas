import crypto from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { PluggyConnectButton } from "@/components/pluggy-connect-button";
import { createClient } from "@/lib/supabase/server";
import { encryptSecret, hashSecret } from "@/lib/crypto";
import {
  SHOPEE_AUTH_PATH,
  SHOPEE_HOST,
  describeError,
  exchangeShopeeCode,
  normalizePixWithdrawals,
  readShopeeConfig,
  refreshShopeeToken,
  refreshWalletOrders,
  saoPauloMidnightUnix,
  signPublic,
  syncMessage,
  syncRange,
  syncRecentShopeeData,
  syncWalletRange,
  writeShopeeConfig,
} from "@/lib/shopee-sync";
import { pullPluggyData, readPluggySettings, revokePluggyItemAndClear, validatePluggyCredentials } from "@/lib/pluggy";

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function text(formData: FormData, name: string) {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function qs(message: string, kind: "ok" | "error" = "ok") {
  const params = new URLSearchParams({ [kind]: message });
  return `/configuracoes?${params.toString()}`;
}

async function requireUser() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  return { supabase, user };
}

async function appOrigin() {
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host");
  if (host) {
    const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") ? "http" : "https");
    return `${proto}://${host}`;
  }
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim().replace(/\/$/, "");
  if (configured) return configured;
  throw new Error("Não foi possível determinar o domínio do painel");
}

async function saveFees(formData: FormData) {
  "use server";
  const { supabase, user } = await requireUser();
  const { error } = await supabase.rpc("update_financial_settings_transaction", {
    p_user_id: user.id,
    p_commission: text(formData, "shopee_commission_percent").replace(",", "."),
    p_fixed_fee: text(formData, "shopee_fixed_fee").replace(",", "."),
    p_filament_price_per_kg: text(formData, "filament_price_per_kg").replace(",", "."),
    p_energy_price_per_kwh: text(formData, "energy_price_per_kwh").replace(",", "."),
    p_default_printer_power_watts: text(formData, "default_printer_power_watts").replace(",", "."),
    p_default_packaging: text(formData, "default_packaging_cost").replace(",", "."),
  });
  if (error) redirect(qs(error.message, "error"));
  revalidatePath("/configuracoes");
  redirect(qs("Taxas e custos salvos; vendas recalculadas."));
}


async function savePluggyIntegration(formData: FormData) {
  "use server";
  const { supabase, user } = await requireUser();
  const current = await readPluggySettings(user.id);
  const clientIdInput = text(formData, "pluggy_client_id");
  const clientSecretInput = text(formData, "pluggy_client_secret");
  const personalReceiverName = text(formData, "pluggy_personal_receiver_name") || "KEVYN APARECIDO FREO";

  const currentClientId = current.credentials?.clientId ?? "";
  const currentClientSecret = current.credentials?.clientSecret ?? "";
  const nextClientId = clientIdInput || currentClientId;
  const nextClientSecret = clientSecretInput || currentClientSecret;

  if (!nextClientId || !nextClientSecret) {
    redirect(qs("Informe o Client ID e o Client Secret da aplicação Pluggy.", "error"));
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(nextClientId)) {
    redirect(qs("Client ID Pluggy inválido. Use o UUID exibido no Dashboard Pluggy.", "error"));
  }
  if (clientIdInput && currentClientId && clientIdInput !== currentClientId && !clientSecretInput) {
    redirect(qs("Ao trocar o Client ID, informe também o Client Secret correspondente.", "error"));
  }

  let validationError = "";
  try {
    await validatePluggyCredentials(nextClientId, nextClientSecret);
  } catch (error) {
    validationError = describeError(error, "Falha ao validar as credenciais Pluggy.");
  }
  if (validationError) redirect(qs(validationError, "error"));

  const { error } = await supabase
    .from("integration_settings")
    .update({
      pluggy_credentials_ciphertext: encryptSecret(JSON.stringify({ clientId: nextClientId, clientSecret: nextClientSecret })),
      pluggy_personal_receiver_name: personalReceiverName,
    })
    .eq("user_id", user.id);
  if (error) redirect(qs(error.message, "error"));
  revalidatePath("/configuracoes");
  redirect(qs("Credenciais Pluggy validadas e salvas."));
}

async function selectPluggyAccount(formData: FormData) {
  "use server";
  const { supabase, user } = await requireUser();
  const accountId = text(formData, "pluggy_account_id");
  if (!accountId) redirect(qs("Selecione a conta bancária.", "error"));

  const { data: account, error: accountError } = await supabase
    .from("pluggy_bank_accounts")
    .select("pluggy_account_id")
    .eq("user_id", user.id)
    .eq("pluggy_account_id", accountId)
    .single();
  if (accountError || !account) redirect(qs(accountError?.message || "Conta Pluggy não encontrada.", "error"));

  const { error } = await supabase
    .from("integration_settings")
    .update({ pluggy_account_id: accountId })
    .eq("user_id", user.id);
  if (error) redirect(qs(error.message, "error"));
  revalidatePath("/configuracoes");
  revalidatePath("/fluxo-caixa");
  redirect(qs("Conta Nubank PJ selecionada."));
}

async function pullPluggy() {
  "use server";
  const { user } = await requireUser();
  let message = "";
  let errorMessage = "";
  try {
    const result = await pullPluggyData(user.id);
    message = result.needsAccountSelection
      ? `Pluggy sincronizada: ${result.transactions} transação(ões). Selecione abaixo qual conta é a Nubank PJ.`
      : `Nubank PJ sincronizado: ${result.transactions} transação(ões) e ${result.accounts} conta(s) atualizadas.`;
  } catch (error) {
    errorMessage = describeError(error, "Falha ao sincronizar a Pluggy.");
  }
  revalidatePath("/configuracoes");
  revalidatePath("/fluxo-caixa");
  redirect(errorMessage ? qs(errorMessage, "error") : qs(message));
}

async function disconnectPluggy() {
  "use server";
  const { user } = await requireUser();
  let errorMessage = "";
  try {
    await revokePluggyItemAndClear(user.id);
  } catch (error) {
    errorMessage = describeError(error, "Falha ao remover a integração Pluggy.");
  }
  revalidatePath("/configuracoes");
  revalidatePath("/fluxo-caixa");
  redirect(errorMessage ? qs(errorMessage, "error") : qs("Integração Nubank PJ removida do painel."));
}

async function saveAiIntegration(formData: FormData) {
  "use server";
  const { supabase, user } = await requireUser();
  const aiProvider = text(formData, "ai_provider") || "webhook";
  if (!["webhook", "openai", "anthropic", "xai"].includes(aiProvider)) {
    redirect(qs("Provedor de IA inválido.", "error"));
  }
  const update: Record<string, unknown> = {
    ai_enabled: text(formData, "ai_enabled") === "on",
    ai_provider: aiProvider,
    ai_model: text(formData, "ai_model") || null,
    ai_webhook_url: text(formData, "ai_webhook_url") || null,
  };
  const aiApiKey = text(formData, "ai_api_key");
  if (aiApiKey) update.ai_api_key_ciphertext = encryptSecret(aiApiKey);
  const { error } = await supabase.from("integration_settings").update(update).eq("user_id", user.id);
  if (error) redirect(qs(error.message, "error"));
  revalidatePath("/configuracoes");
  redirect(qs("Integração de IA salva."));
}

async function connectShopee(formData: FormData) {
  "use server";
  const { user } = await requireUser();
  const partnerId = text(formData, "partner_id");
  const partnerKey = text(formData, "partner_key");
  if (!/^\d+$/.test(partnerId)) redirect(qs("Partner ID da Shopee deve conter somente números.", "error"));
  if (!partnerKey) redirect(qs("Partner Key da Shopee é obrigatória.", "error"));

  await writeShopeeConfig(user.id, { partnerId, partnerKey });
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = signPublic(partnerId, partnerKey, SHOPEE_AUTH_PATH, timestamp);
  const callbackUrl = `${await appOrigin()}/configuracoes`;
  const url = new URL(`${SHOPEE_HOST}${SHOPEE_AUTH_PATH}`);
  url.searchParams.set("partner_id", partnerId);
  url.searchParams.set("timestamp", String(timestamp));
  url.searchParams.set("sign", sign);
  url.searchParams.set("redirect", callbackUrl);
  redirect(url.toString());
}

async function syncRecentShopee() {
  "use server";
  const { user } = await requireUser();
  let message = "";
  let errorMessage = "";
  try {
    message = await syncRecentShopeeData(user.id);
    for (const path of ["/dashboard", "/vendas", "/produtos", "/fluxo-caixa", "/contas-pagar", "/resumo", "/configuracoes"]) revalidatePath(path);
  } catch (error) {
    console.error("ERRO SYNC SHOPEE:", error);
    errorMessage = describeError(error, "Falha desconhecida ao sincronizar a Shopee.");
  }
  redirect(errorMessage ? qs(errorMessage, "error") : qs(message));
}

async function syncShopeeMonth(formData: FormData) {
  "use server";
  const { user } = await requireUser();
  const month = text(formData, "month");
  if (!/^\d{4}-\d{2}$/.test(month)) redirect(qs("Mês inválido.", "error"));
  const [year, monthNumber] = month.split("-").map(Number);
  if (monthNumber < 1 || monthNumber > 12) redirect(qs("Mês inválido.", "error"));

  const nowParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const nowMap = Object.fromEntries(nowParts.map((part) => [part.type, part.value]));
  const currentMonth = `${nowMap.year}-${nowMap.month}`;
  if (month > currentMonth) redirect(qs("Não é permitido importar mês futuro.", "error"));

  const nextYear = monthNumber === 12 ? year + 1 : year;
  const nextMonth = monthNumber === 12 ? 1 : monthNumber + 1;
  const from = saoPauloMidnightUnix(year, monthNumber, 1);
  const nextStart = saoPauloMidnightUnix(nextYear, nextMonth, 1);
  const now = Math.floor(Date.now() / 1000);
  const to = Math.min(nextStart - 1, now);

  let config = await readShopeeConfig(user.id);
  if (!config?.shopId || !config.refreshToken) return redirect(qs("Conecte a Shopee primeiro.", "error"));

  let message = "";
  let errorMessage = "";
  try {
    config = await refreshShopeeToken(user.id, config);
    let orders = await syncRange(user.id, config, from, to, "create_time");
    const wallet = await syncWalletRange(user.id, config, from, to);
    await normalizePixWithdrawals(user.id);
    orders = await refreshWalletOrders(user.id, config, orders, wallet.orderSns);
    revalidatePath("/dashboard");
    revalidatePath("/vendas");
    revalidatePath("/produtos");
    revalidatePath("/fluxo-caixa");
    revalidatePath("/contas-pagar");
    revalidatePath("/resumo");
    revalidatePath("/configuracoes");
    message = syncMessage(`Mês ${month}`, orders, wallet);
  } catch (error) {
    console.error("ERRO IMPORTAÇÃO SHOPEE:", error);
    errorMessage = describeError(error, "Falha desconhecida ao importar o mês da Shopee.");
  }
  redirect(errorMessage ? qs(errorMessage, "error") : qs(message));
}

async function disconnectShopee() {
  "use server";
  const { user } = await requireUser();
  await writeShopeeConfig(user.id, null);
  revalidatePath("/configuracoes");
  redirect(qs("Conexão Shopee removida deste painel."));
}

async function generateN8nSecret() {
  "use server";
  const { supabase, user } = await requireUser();
  const secret = crypto.randomBytes(32).toString("base64url");
  const { error } = await supabase
    .from("integration_settings")
    .update({ n8n_ingest_secret_hash: hashSecret(secret) })
    .eq("user_id", user.id);
  if (error) redirect(qs(error.message, "error"));
  const cookieStore = await cookies();
  cookieStore.set("freo_n8n_secret_once", secret, {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/configuracoes",
    maxAge: 120,
  });
  revalidatePath("/configuracoes");
  redirect(qs("Novo segredo do n8n gerado. Copie-o agora."));
}

async function addCategory(formData: FormData) {
  "use server";
  const { supabase } = await requireUser();
  const name = text(formData, "name");
  const type = text(formData, "type");
  if (!name || !["expense", "income"].includes(type)) redirect(qs("Categoria inválida.", "error"));
  const { error } = await supabase.from("categories").insert({ name, type });
  if (error) redirect(qs(error.message, "error"));
  revalidatePath("/configuracoes");
  redirect(qs("Categoria adicionada."));
}

async function deleteCategory(formData: FormData) {
  "use server";
  const { supabase } = await requireUser();
  const id = text(formData, "id");
  const { error } = await supabase.from("categories").delete().eq("id", id).eq("is_system", false);
  if (error) redirect(qs(error.message, "error"));
  revalidatePath("/configuracoes");
  redirect(qs("Categoria removida."));
}

async function addCustomColumn(formData: FormData) {
  "use server";
  const { supabase } = await requireUser();
  const tableName = text(formData, "table_name");
  const label = text(formData, "label");
  const dataType = text(formData, "data_type");
  const typedKey = text(formData, "key");
  const generatedKey = label
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  const key = typedKey || generatedKey;
  if (!label || !/^[a-z][a-z0-9_]*$/.test(key)) redirect(qs("Rótulo/chave da coluna inválido.", "error"));
  if (!["sales", "products", "expenses", "income"].includes(tableName)) redirect(qs("Tabela inválida.", "error"));
  if (!["text", "number", "date", "boolean"].includes(dataType)) redirect(qs("Tipo de coluna inválido.", "error"));
  const { error } = await supabase.from("custom_columns").insert({ table_name: tableName, label, key, data_type: dataType });
  if (error) redirect(qs(error.message, "error"));
  revalidatePath("/configuracoes");
  redirect(qs("Coluna adicionada."));
}

async function deleteCustomColumn(formData: FormData) {
  "use server";
  const { supabase } = await requireUser();
  const id = text(formData, "id");
  const { error } = await supabase.from("custom_columns").delete().eq("id", id);
  if (error) redirect(qs(error.message, "error"));
  revalidatePath("/configuracoes");
  redirect(qs("Coluna removida."));
}

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function ConfiguracoesPage({ searchParams }: PageProps) {
  const params = await searchParams;
  const { supabase, user } = await requireUser();

  const callbackCode = first(params.code);
  const callbackShopId = first(params.shop_id);
  if (callbackCode || callbackShopId) {
    if (!callbackCode || !callbackShopId || !/^\d+$/.test(callbackShopId)) {
      return redirect(qs("Retorno da Shopee incompleto.", "error"));
    }
    const current = await readShopeeConfig(user.id);
    if (!current) return redirect(qs("Partner ID/Partner Key não encontrados. Conecte novamente.", "error"));
    let callbackError = "";
    try {
      const connected = await exchangeShopeeCode(current, callbackCode, callbackShopId);
      await writeShopeeConfig(user.id, connected);
    } catch (error) {
      callbackError = describeError(error, "Falha ao concluir autorização da Shopee.");
    }
    redirect(callbackError ? qs(callbackError, "error") : qs("Shopee conectada com sucesso."));
  }

  const [feesResult, integrationResult, categoriesResult, columnsResult, shopee, pluggy, pluggyAccountsResult] = await Promise.all([
    supabase.from("fee_settings").select("*").single(),
    supabase.from("integration_settings").select("ai_enabled,ai_provider,ai_model,ai_webhook_url").single(),
    supabase.from("categories").select("*").order("type").order("name"),
    supabase.from("custom_columns").select("*").order("table_name").order("position"),
    readShopeeConfig(user.id),
    readPluggySettings(user.id),
    supabase.from("pluggy_bank_accounts").select("pluggy_account_id,name,marketing_name,number_masked,balance,currency_code,synced_at").eq("user_id", user.id).order("name"),
  ]);

  if (feesResult.error) throw feesResult.error;
  if (integrationResult.error) throw integrationResult.error;
  if (categoriesResult.error) throw categoriesResult.error;
  if (columnsResult.error) throw columnsResult.error;
  if (pluggyAccountsResult.error) throw pluggyAccountsResult.error;

  const fees = feesResult.data;
  const integration = integrationResult.data;
  const categories = categoriesResult.data ?? [];
  const columns = columnsResult.data ?? [];
  const pluggyAccounts = pluggyAccountsResult.data ?? [];
  const pluggyConfigured = Boolean(pluggy.credentials);
  const pluggyConnected = Boolean(pluggy.pluggy_item_id);
  const selectedPluggyAccount = pluggyAccounts.find((account: any) => account.pluggy_account_id === pluggy.pluggy_account_id) ?? null;
  const cookieStore = await cookies();
  const n8nSecret = cookieStore.get("freo_n8n_secret_once")?.value;
  const connected = Boolean(shopee?.shopId && shopee?.refreshToken);
  const nowParts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const nowMap = Object.fromEntries(nowParts.map((part) => [part.type, part.value]));
  const currentMonth = `${nowMap.year}-${nowMap.month}`;

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-bold">Configurações</h1>
        <p className="text-sm text-muted-foreground">Alterar taxas recalcula todas as vendas existentes.</p>
      </div>

      {first(params.ok) ? (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-300">
          {first(params.ok)}
        </div>
      ) : null}
      {first(params.error) ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {first(params.error)}
        </div>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Taxas Shopee e parâmetros de produção</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <form action={saveFees} className="grid gap-3 md:grid-cols-3 xl:grid-cols-6">
            <div><Label htmlFor="shopee_commission_percent">Comissão (%)</Label><Input id="shopee_commission_percent" name="shopee_commission_percent" inputMode="decimal" min="0" max="100" step="0.0001" defaultValue={fees.shopee_commission_percent ?? "20.0000"} required /></div>
            <div><Label htmlFor="shopee_fixed_fee">Taxa fixa / unidade vendida (R$)</Label><Input id="shopee_fixed_fee" name="shopee_fixed_fee" inputMode="decimal" min="0" step="0.01" defaultValue={fees.shopee_fixed_fee ?? "5.00"} required /></div>
            <div><Label htmlFor="filament_price_per_kg">Filamento (R$ / kg)</Label><Input id="filament_price_per_kg" name="filament_price_per_kg" inputMode="decimal" min="0" step="0.0001" defaultValue={fees.filament_price_per_kg ?? "0.0000"} required /></div>
            <div><Label htmlFor="energy_price_per_kwh">Energia (R$ / kWh)</Label><Input id="energy_price_per_kwh" name="energy_price_per_kwh" inputMode="decimal" min="0" step="0.0001" defaultValue={fees.energy_price_per_kwh ?? "0.0000"} required /></div>
            <div><Label htmlFor="default_printer_power_watts">Potência padrão (W)</Label><Input id="default_printer_power_watts" name="default_printer_power_watts" inputMode="decimal" min="0" step="0.01" defaultValue={fees.default_printer_power_watts ?? "0.0000"} required /></div>
            <div><Label htmlFor="default_packaging_cost">Embalagem padrão / un. (R$)</Label><Input id="default_packaging_cost" name="default_packaging_cost" inputMode="decimal" min="0" step="0.0001" defaultValue={fees.default_packaging_cost ?? "0.0000"} required /></div>
            <div className="md:col-span-3 xl:col-span-6">
              <p className="mb-3 text-xs text-muted-foreground">Shopee: a comissão percentual é calculada por unidade e a taxa fixa é multiplicada pela quantidade vendida; o frete não entra na base configurada. Produção: filamento por gramas e energia = horas × W ÷ 1000 × R$/kWh.</p>
              <PendingSubmitButton pendingText="Salvando e recalculando...">Salvar e recalcular vendas</PendingSubmitButton>
            </div>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Integração Shopee</CardTitle></CardHeader>
        <CardContent className="space-y-4">
          {connected ? (
            <>
              <div className="grid gap-3 rounded-lg border p-4 md:grid-cols-3">
                <div><div className="text-xs text-muted-foreground">Status</div><div className="font-semibold text-emerald-600">● Conectada</div></div>
                <div><div className="text-xs text-muted-foreground">Shop ID</div><div className="font-mono text-sm">{shopee?.shopId}</div></div>
                <div><div className="text-xs text-muted-foreground">Última sincronização</div><div className="text-sm">{shopee?.lastSyncAt ? new Date(shopee.lastSyncAt).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }) : "Ainda não executada"}</div></div>
              </div>

              <div className="flex flex-wrap gap-2">
                <form action={syncRecentShopee}><PendingSubmitButton pendingText="Sincronizando Shopee...">Sincronizar pedidos + financeiro</PendingSubmitButton></form>
                <form action={disconnectShopee}><PendingSubmitButton pendingText="Removendo..." variant="outline">Remover conexão</PendingSubmitButton></form>
              </div>

              <form action={syncShopeeMonth} className="grid gap-3 rounded-lg border p-4 md:grid-cols-[240px_auto] md:items-end">
                <div>
                  <Label htmlFor="month">Importar/reimportar um mês</Label>
                  <Input id="month" name="month" type="month" max={currentMonth} defaultValue={currentMonth} required />
                </div>
                <div><PendingSubmitButton pendingText="Importando mês..." variant="outline">Importar mês + financeiro</PendingSubmitButton></div>
              </form>
            </>
          ) : (
            <form action={connectShopee} className="grid gap-3 md:grid-cols-2">
              <div>
                <Label htmlFor="partner_id">Partner ID</Label>
                <Input id="partner_id" name="partner_id" inputMode="numeric" defaultValue={shopee?.partnerId ?? ""} placeholder="Ex.: 1234567" required />
              </div>
              <div>
                <Label htmlFor="partner_key">Partner Key</Label>
                <Input id="partner_key" name="partner_key" type="password" placeholder="Cole a Partner Key da Shopee Open Platform" required />
              </div>
              <div className="md:col-span-2"><PendingSubmitButton pendingText="Conectando...">Conectar Shopee</PendingSubmitButton></div>
            </form>
          )}
        </CardContent>
      </Card>


      <Card>
        <CardHeader>
          <CardTitle>Nubank PJ via Meu Pluggy (uso próprio)</CardTitle>
          <p className="text-sm text-muted-foreground">
            Integração gratuita para uso próprio. Primeiro conecte a conta Nubank PJ em <a className="underline" href="https://meu.pluggy.ai" target="_blank" rel="noreferrer">meu.pluggy.ai</a>. Depois crie uma aplicação no <a className="underline" href="https://dashboard.pluggy.ai" target="_blank" rel="noreferrer">Dashboard Pluggy</a>, copie o Client ID/Secret e salve abaixo. O botão deste painel executa o vínculo da conta que já está no Meu Pluggy com essa aplicação; ele não substitui a autorização inicial do Nubank no Meu Pluggy.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <form action={savePluggyIntegration} className="grid gap-3 md:grid-cols-2">
            <div>
              <Label htmlFor="pluggy_client_id">Pluggy Client ID</Label>
              <Input id="pluggy_client_id" name="pluggy_client_id" defaultValue={pluggy.credentials?.clientId ?? ""} placeholder="UUID da aplicação Pluggy" required={!pluggyConfigured} />
            </div>
            <div>
              <Label htmlFor="pluggy_client_secret">Pluggy Client Secret</Label>
              <Input id="pluggy_client_secret" name="pluggy_client_secret" type="password" placeholder={pluggyConfigured ? "Deixe vazio para manter o atual" : "Client Secret da aplicação"} required={!pluggyConfigured} />
            </div>
            <div className="md:col-span-2">
              <Label htmlFor="pluggy_personal_receiver_name">Nome que identifica retirada para uso pessoal</Label>
              <Input id="pluggy_personal_receiver_name" name="pluggy_personal_receiver_name" defaultValue={pluggy.pluggy_personal_receiver_name || "KEVYN APARECIDO FREO"} required />
              <p className="mt-1 text-xs text-muted-foreground">Pix de saída cujo destinatário corresponda a este nome será classificado como retirada pessoal. Os demais débitos serão classificados como gasto da Freo Figures e podem ser corrigidos manualmente no Fluxo de Caixa.</p>
            </div>
            <div className="md:col-span-2"><PendingSubmitButton pendingText="Validando Pluggy...">Salvar e validar credenciais Pluggy</PendingSubmitButton></div>
          </form>

          <div className="border-t pt-4">
            <div className="mb-3 grid gap-3 rounded-lg border p-4 md:grid-cols-4">
              <div><div className="text-xs text-muted-foreground">Credenciais</div><div className={pluggyConfigured ? "font-semibold text-emerald-600" : "font-semibold"}>{pluggyConfigured ? "● Válidas/salvas" : "Não configuradas"}</div></div>
              <div><div className="text-xs text-muted-foreground">Vínculo Meu Pluggy</div><div className={pluggyConnected ? "font-semibold text-emerald-600" : "font-semibold"}>{pluggyConnected ? "● Vinculado" : "Não vinculado"}</div></div>
              <div><div className="text-xs text-muted-foreground">Conta usada</div><div className="text-sm">{selectedPluggyAccount ? `${selectedPluggyAccount.marketing_name || selectedPluggyAccount.name}${selectedPluggyAccount.number_masked ? ` · ${selectedPluggyAccount.number_masked}` : ""}` : "Ainda não selecionada"}</div></div>
              <div><div className="text-xs text-muted-foreground">Última cópia para o painel</div><div className="text-sm">{pluggy.pluggy_last_sync_at ? new Date(pluggy.pluggy_last_sync_at).toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }) : "Ainda não executada"}</div></div>
            </div>

            <div className="flex flex-wrap gap-2">
              <PluggyConnectButton configured={pluggyConfigured} itemId={pluggy.pluggy_item_id} />
              {pluggyConnected ? <form action={pullPluggy}><PendingSubmitButton pendingText="Sincronizando Nubank..." variant="outline">Atualizar dados salvos da Pluggy</PendingSubmitButton></form> : null}
              {pluggyConnected ? <form action={disconnectPluggy}><PendingSubmitButton pendingText="Removendo integração..." variant="outline">Remover integração Nubank</PendingSubmitButton></form> : null}
            </div>
          </div>

          {pluggyConnected && pluggyAccounts.length > 1 ? (
            <form action={selectPluggyAccount} className="grid gap-3 rounded-lg border p-4 md:grid-cols-[1fr_auto] md:items-end">
              <div>
                <Label htmlFor="pluggy_account_id">Qual conta deve representar o Nubank PJ no Fluxo de Caixa?</Label>
                <select id="pluggy_account_id" name="pluggy_account_id" className="h-10 w-full rounded-md border bg-background px-3" defaultValue={pluggy.pluggy_account_id ?? ""} required>
                  <option value="" disabled>Selecione a conta</option>
                  {pluggyAccounts.map((account: any) => <option key={account.pluggy_account_id} value={account.pluggy_account_id}>{account.marketing_name || account.name}{account.number_masked ? ` · ${account.number_masked}` : ""}</option>)}
                </select>
              </div>
              <PendingSubmitButton pendingText="Salvando conta..." variant="outline">Usar esta conta</PendingSubmitButton>
            </form>
          ) : null}

          {selectedPluggyAccount ? (
            <div className="rounded-lg bg-muted p-3 text-sm">
              <b>Saldo sincronizado da conta:</b> {new Intl.NumberFormat("pt-BR", { style: "currency", currency: selectedPluggyAccount.currency_code || "BRL" }).format(Number(selectedPluggyAccount.balance ?? 0))}
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>IA Gestão Financeira e n8n</CardTitle>
          <p className="text-sm text-muted-foreground">O webhook alimenta a memória financeira e recebe as mensagens do chat. Depois de salvar, faça a primeira sincronização no painel de Assistentes de IA.</p>
        </CardHeader>
        <CardContent className="space-y-4">
          <form action={saveAiIntegration} className="grid gap-3 md:grid-cols-2">
            <div><Label htmlFor="ai_webhook_url">Webhook n8n da IA Gestão Financeira</Label><Input id="ai_webhook_url" name="ai_webhook_url" defaultValue={integration.ai_webhook_url ?? ""} placeholder="https://seu-n8n/webhook/FREO_FINANCEIRO_AI" /></div>
            <div>
              <Label htmlFor="ai_enabled">Análise com IA</Label>
              <select id="ai_enabled" name="ai_enabled" className="h-10 w-full rounded-md border bg-background px-3" defaultValue={integration.ai_enabled ? "on" : "off"}>
                <option value="off">Desativada</option><option value="on">Ativada</option>
              </select>
            </div>
            <div>
              <Label htmlFor="ai_provider">Provedor IA</Label>
              <select id="ai_provider" name="ai_provider" className="h-10 w-full rounded-md border bg-background px-3" defaultValue={integration.ai_provider ?? "webhook"}>
                <option value="webhook">Webhook n8n</option><option value="openai">OpenAI</option><option value="anthropic">Claude / Anthropic</option><option value="xai">Grok / xAI</option>
              </select>
            </div>
            <div><Label htmlFor="ai_model">Modelo (API direta)</Label><Input id="ai_model" name="ai_model" defaultValue={integration.ai_model ?? ""} placeholder="Vazio usa gpt-5.4-mini no chat de estoque" /></div>
            <div><Label htmlFor="ai_api_key">API Key IA</Label><Input id="ai_api_key" name="ai_api_key" type="password" placeholder="Deixe vazio para manter a chave atual" /></div>
            <div className="md:col-span-2"><PendingSubmitButton pendingText="Salvando...">Salvar integração de IA</PendingSubmitButton></div>
          </form>

          <div className="grid gap-3 border-t pt-4 md:grid-cols-2">
            <div><Label>Endpoint de recebimento n8n</Label><div className="flex h-10 items-center rounded-md border bg-muted px-3 font-mono text-xs">/api/integrations/n8n/sales</div></div>
            <div className="flex items-end"><form action={generateN8nSecret}><PendingSubmitButton pendingText="Gerando..." variant="outline">Gerar segredo do n8n</PendingSubmitButton></form></div>
            {n8nSecret ? (
              <div className="md:col-span-2 rounded-lg bg-muted p-3 text-sm">
                <b>Copie agora; este segredo expira da tela em 2 minutos:</b>
                <div className="mt-1 break-all font-mono">{n8nSecret}</div>
                <div className="mt-1">Header: <code>x-freo-secret</code></div>
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Categorias</CardTitle></CardHeader>
        <CardContent>
          <form action={addCategory} className="mb-3 flex flex-col gap-2 md:flex-row">
            <Input name="name" placeholder="Nova categoria" required />
            <select name="type" className="h-10 rounded-md border bg-background px-3" defaultValue="expense"><option value="expense">Saída</option><option value="income">Entrada</option></select>
            <PendingSubmitButton pendingText="Adicionando...">Adicionar</PendingSubmitButton>
          </form>
          <div className="flex flex-wrap gap-2 text-sm text-muted-foreground">
            {categories.map((category) => (
              <div key={category.id} className="inline-flex items-center gap-1 rounded bg-muted px-2 py-1">
                {category.name} ({category.type === "expense" ? "saída" : "entrada"})
                {!category.is_system ? (
                  <form action={deleteCategory} className="inline"><input type="hidden" name="id" value={category.id} /><button type="submit" className="text-red-600" aria-label={`Excluir ${category.name}`}>×</button></form>
                ) : null}
              </div>
            ))}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader><CardTitle>Colunas extras</CardTitle></CardHeader>
        <CardContent>
          <form action={addCustomColumn} className="grid gap-2 md:grid-cols-5">
            <select name="table_name" className="h-10 rounded-md border bg-background px-3" defaultValue="sales"><option value="sales">Vendas</option><option value="products">Produtos</option><option value="expenses">Saídas / Compras</option><option value="income">Entradas</option></select>
            <Input name="label" placeholder="Rótulo" required />
            <select name="data_type" className="h-10 rounded-md border bg-background px-3" defaultValue="text"><option value="text">Texto</option><option value="number">Número</option><option value="date">Data</option><option value="boolean">Sim/Não</option></select>
            <Input name="key" placeholder="chave_opcional" />
            <PendingSubmitButton pendingText="Adicionando...">Adicionar coluna</PendingSubmitButton>
          </form>
          <div className="mt-3 text-sm text-muted-foreground">
            {columns.length ? columns.map((column) => (
              <div key={column.id} className="mr-2 mb-1 inline-flex items-center gap-1 rounded bg-muted px-2 py-1">
                {column.table_name}: {column.label}
                <form action={deleteCustomColumn} className="inline"><input type="hidden" name="id" value={column.id} /><button type="submit" className="text-red-600" aria-label={`Excluir ${column.label}`}>×</button></form>
              </div>
            )) : "Nenhuma coluna extra."}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
