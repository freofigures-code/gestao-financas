export async function register() {
  // A comparação direta com NEXT_RUNTIME deixa o Next tirar este import da versão "edge".
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (process.env.NODE_ENV !== "production" || process.env.NEXT_PHASE === "phase-production-build" || process.env.AUTO_SYNC === "off") return;
    const { startAutoSync } = await import("@/lib/auto-sync");
    startAutoSync();
  }
}
