"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { createClient } from "@/lib/supabase/client";

const KEY = "freo_bank_enabled";

/**
 * Liga/desliga os valores do banco no painel. Fica salvo na conta do usuário (vale no celular e no computador).
 * Desligar não apaga dados nem remove a integração. `null` = ainda carregando a preferência.
 */
export function useBankEnabled() {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    void createClient().auth.getUser().then(({ data }) => {
      if (alive) setEnabled(data.user?.user_metadata?.[KEY] !== false);
    }).catch(() => { if (alive) setEnabled(true); });
    return () => { alive = false; };
  }, []);

  const toggle = useCallback(async () => {
    if (enabled === null || saving) return;
    const next = !enabled;
    setSaving(true);
    setEnabled(next);
    const { error } = await createClient().auth.updateUser({ data: { [KEY]: next } });
    if (error) {
      setEnabled(!next);
      toast.error(`Não foi possível salvar: ${error.message}`);
    } else {
      toast.success(next ? "Valores do banco ativados." : "Valores do banco desativados.");
    }
    setSaving(false);
  }, [enabled, saving]);

  return { enabled, saving, toggle };
}
