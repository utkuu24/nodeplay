export async function register() {
  const isBuild = process.env.NEXT_PHASE === "phase-production-build";
  if (process.env.NEXT_RUNTIME === "nodejs" && !isBuild) {
    const { ensureWatcherStarted } = await import("@/lib/server/watcher");
    ensureWatcherStarted();
  }
}
