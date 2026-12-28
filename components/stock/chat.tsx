"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Loader2, Send } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { Proposal } from "@/components/stock/proposal";
import { stockFetch } from "@/components/stock/types";
import type { Row } from "@/lib/stock-proposal";

type Message = { id: string; role: "user" | "assistant"; content: string; action_id?: string | null; stock_actions?: { status: string; payload?: { rows?: Row[] } } | null };
const EXAMPLES = ["O que imprimo agora?", "Algum pedido vai atrasar?", "Quais peças devo ter prontas?", "Os pedidos de hoje estão prontos e sobrou 1 Nossa Senhora 15"];

export function StockChat({ onChanged }: { onChanged: () => void }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const data = await stockFetch<{ messages: Message[]; configured: boolean }>("chat");
    setMessages(data.messages);
    setConfigured(data.configured);
  }, []);

  useEffect(() => { load().catch((error) => toast.error(error.message)); }, [load]);
  useEffect(() => {
    const box = scroll.current;
    if (!box) return;
    // Cartão novo: mostra a pergunta primeiro, não o fim dele.
    const card = messages[messages.length - 1]?.stock_actions?.status === "pending" ? box.querySelector<HTMLElement>("[data-card]") : null;
    box.scrollTop = card ? box.scrollTop + card.getBoundingClientRect().top - box.getBoundingClientRect().top - 8 : box.scrollHeight;
  }, [messages, busy]);

  async function send(content: string) {
    if (!content.trim() || busy) return;
    setDraft("");
    setBusy(true);
    setMessages((current) => [...current, { id: "sending", role: "user", content: content.trim() }]);
    try {
      const result = await stockFetch<{ changed: boolean }>("chat", { method: "POST", body: { message: content } });
      if (result.changed) onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Falha ao enviar.");
      setDraft(content);
    } finally {
      await load().catch(() => undefined);
      setBusy(false);
    }
  }

  async function decide(id: string, apply: boolean, choices?: number[]) {
    setBusy(true);
    try {
      await stockFetch("actions", { method: "POST", body: { id, apply, choices } });
      if (apply) onChanged();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Falha ao confirmar.");
    } finally {
      await load().catch(() => undefined);
      setBusy(false);
    }
  }

  return (
    <section className="flex h-[calc(100dvh-20rem)] min-h-[420px] flex-col rounded-2xl border bg-card">
      <div ref={scroll} className="flex-1 space-y-3 overflow-y-auto p-3 sm:p-4">
        {configured === false ? (
          <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
            Para conversar, abra <Link className="font-semibold underline" href="/configuracoes">Configurações</Link>, escolha OpenAI como provedor e salve sua API Key.
          </div>
        ) : null}
        {messages.length === 0 && configured ? (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">Pergunte ou diga o que aconteceu no estoque.</p>
            {EXAMPLES.map((example) => <button key={example} type="button" className="block w-full rounded-xl border px-3 py-3 text-left text-sm hover:bg-muted" onClick={() => void send(example)}>{example}</button>)}
          </div>
        ) : null}
        {messages.map((message) => (
          <div key={message.id} data-card={message.stock_actions?.status === "pending" || undefined} className={cn(message.stock_actions?.status !== "pending" && "max-w-[88%]", message.role === "user" && "ml-auto")}>
            <div className={cn("whitespace-pre-wrap break-words rounded-2xl px-4 py-3 text-sm leading-6", message.role === "user" ? "bg-indigo-600 text-white" : "border bg-muted/40")}>{message.content}</div>
            {message.action_id && message.stock_actions?.status === "pending" ? (
              <Proposal rows={message.stock_actions.payload?.rows} busy={busy} onDecide={(apply, choices) => void decide(message.action_id!, apply, choices)} />
            ) : null}
          </div>
        ))}
        {busy ? <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 size={15} className="animate-spin" /> Consultando...</div> : null}
      </div>
      <form className="flex items-end gap-2 border-t p-3" onSubmit={(event) => { event.preventDefault(); void send(draft); }}>
        <textarea
          aria-label="Mensagem" rows={1} maxLength={4000} value={draft} disabled={configured === false}
          placeholder="Ex.: terminei 3 Aparecida 15"
          className="max-h-32 min-h-11 flex-1 resize-none rounded-xl border bg-background px-3 py-2.5 text-base outline-none focus:border-indigo-500"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(draft); } }}
        />
        <Button type="submit" size="icon" className="h-11 w-11 shrink-0" aria-label="Enviar" disabled={busy || !draft.trim()}><Send size={18} /></Button>
      </form>
    </section>
  );
}
