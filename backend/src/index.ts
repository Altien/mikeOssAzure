// Telemetry must initialize before network clients are imported.
import "dotenv/config";
import "./telemetry";
import { Worker as ThreadWorker } from "node:worker_threads";
import path from "node:path";
import { installProcessGuards } from "./lib/processGuards";
installProcessGuards();
// Dev divergence (sync-log: 86549414): Dev has no src/instrument.ts; each
// entrypoint installs upstream's provider-error log redaction before anything
// can log (provider errors carry the prompt and the provider's response).
import { installErrorLogRedaction } from "./lib/log";
installErrorLogRedaction();
// After telemetry (App Insights' console patch) and before initSentry (its
// console.error wrapper): docs/structured-logging.md.
import { installStructuredLogging } from "./lib/logging/install";
const logging = installStructuredLogging({ proc: "api" });
// Dev divergence (sync-log: b625334f): dev's structured root logger is
// imported as rootLog so upstream's central line logger keeps the name `log`.
import { log as rootLog } from "./lib/logging/root";
import { readTenantDebugSwitches } from "./lib/logging/tenantDebugStore";
import { buildApp } from "./app";
import { initDownloadSigningSecret } from "./lib/downloadTokens";
import { initStorage } from "./lib/storage";
import { initManifestSigningKey, manifestPublicKey } from "./lib/manifestSigning";
import { checkSchemaVersion } from "./lib/schemaCheck";
import { initServerSessionKeys } from "./lib/serverSession";
import { closeStreamRunCluster, initStreamRunCluster, streamRunCluster } from "./lib/streamRunCluster";
import { installStreamRunRelayHandler } from "./lib/streamRuns";
import { preloadDesktopJournal, recoverDesktopChatTurns, submitClientToolResult } from "./modules/chat/chat.service";
import { preloadPiModelLayer } from "./lib/llm/pi/load";
import { isDesktopBackend } from "./lib/desktop";
import { enforceDocumentLifecycleMigration } from "./lib/dbq/lifecycleGuard";
import { ensureInstallTenant } from "./lib/tenantContext";
import { createPlatformSupabase, createServerSupabase } from "./lib/supabase";
import { startAllWorkers, stopAllWorkers, WORKER_ROLES, type WorkerRole } from "./workerRuntime";
import { startRoleThreads, stopRoleThreads } from "./lib/workerRoleThreads";
import { initSentry } from "./lib/observability/sentry";
import { runtimeSentrySettings } from "./lib/observability/sentrySettings";
import { failBoot, listenOrFail } from "./lib/processLifecycle";
import { stopExtractionProcess } from "./lib/extraction/isolated";
import { flushLlmUsage } from "./lib/llm/usage";
import { probeStampRuntime } from "./lib/stampRuntime";
import { extractionLauncherWarnings, storagePublicEndpointWarnings } from "./lib/runtimeConfig";
import { flushToolActivity } from "./lib/toolActivity";
import { drainStdout, log, tpl } from "./lib/log";

const PORT = process.env.PORT ?? 3001;
const HOST = process.env.HOST?.trim() || undefined;
const workersMode = process.env.WORKERS_MODE === "inline" || process.env.WORKERS_MODE === "none"
  ? process.env.WORKERS_MODE : "thread";
let shuttingDown = false;

async function startThread(role: WorkerRole): Promise<ThreadWorker> {
  const isTs = __filename.endsWith(".ts");
  // Compiled threads inherit source-map/V8 flags; retain Dev readiness handshake.
  const entry = path.join(__dirname, isTs ? "workerThread.ts" : "workerThread.js");
  const thread = new ThreadWorker(entry, { ...(isTs ? { execArgv: ["--require", "tsx/cjs"] } : {}), workerData: { role } });
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Worker thread startup timed out")), 30_000);
      const onMessage = (message: unknown) => {
        if (message === "ready") {
          clearTimeout(timeout);
          thread.off("error", onError);
          thread.off("exit", onExit);
          thread.off("message", onMessage);
          resolve();
        } else if (message && typeof message === "object" && "error" in message) {
          clearTimeout(timeout);
          reject(new Error(String(message.error)));
        }
      };
      const onError = (error: Error) => { clearTimeout(timeout); reject(error); };
      const onExit = (code: number) => { clearTimeout(timeout); reject(new Error(`Worker thread exited during startup (${code})`)); };
      thread.on("message", onMessage);
      thread.once("error", onError);
      thread.once("exit", onExit);
    });
  } catch (error) {
    await thread.terminate();
    throw error;
  }
  thread.on("error", (error) => {
    if (!shuttingDown) {
      console.error("Worker thread failed", error);
      process.exit(1);
    }
  });
  thread.on("exit", (code) => {
    if (!shuttingDown) {
      console.error(`Worker thread exited unexpectedly (${code})`);
      process.exit(1);
    }
  });
  return thread;
}

async function start(): Promise<void> {
  // The worker thread inherits this resolved value, including an explicit opt-out.
  process.env.SENTRY_DSN = (await runtimeSentrySettings(["backend"])).backend;
  initSentry("api");
  await initServerSessionKeys();
  // Fail fast on the document-lifecycle contract (upstream order: before any
  // other database-dependent startup) so a missing migration is reported as
  // such rather than as a stream-run connection failure.
  await enforceDocumentLifecycleMigration();
  if (process.env.MIKE_DESKTOP_PI_JOURNAL_DIR) {
    await recoverDesktopChatTurns(createServerSupabase(), process.env.MIKE_DESKTOP_PI_JOURNAL_DIR);
  }
  await probeStampRuntime();
  // Multi-tenant phase 1: the install's tenant row exists before any request
  // or job writes a row whose tenant_id defaults from the request context.
  await ensureInstallTenant(createPlatformSupabase());
  logging.debugSwitches.start(readTenantDebugSwitches);
  await initStreamRunCluster();
  installStreamRunRelayHandler(async (payload) => {
    if (!payload || typeof payload !== "object") return false;
    const { callId, userId, result, runId, fence } = payload as Record<string, unknown>;
    if (typeof callId !== "string" || typeof userId !== "string" || typeof runId !== "string" || typeof fence !== "string") return false;
    const cluster = streamRunCluster();
    const [call, run] = await Promise.all([cluster?.toolCall(callId, userId), cluster?.lookup(runId)]);
    if (!cluster || !call || !run || call.owner_instance !== cluster.instanceId || call.run_id !== runId || call.fence !== fence || run.fence !== fence) return false;
    const delivered = submitClientToolResult(callId, userId, result);
    if (delivered) void cluster.settleToolCall(callId, userId).catch(() => {});
    return delivered;
  });
  await initDownloadSigningSecret();
  await initStorage();
  // Upstream 2ada45fb: name a storage endpoint browsers cannot reach (R2/S3
  // driver only reads these variables; Azure Blob installs leave them unset).
  for (const warning of storagePublicEndpointWarnings()) {
    log.warn(tpl`[storage] ${warning}`);
  }
  for (const warning of extractionLauncherWarnings()) {
    log.warn(tpl`[extraction] ${warning}`);
  }
  await initManifestSigningKey();
  const signingKey = manifestPublicKey();
  if (signingKey) console.log(`Export manifests signed with key ${signingKey.key_id}`);

  const threads = workersMode === "thread" ? await startRoleThreads(WORKER_ROLES, startThread) : [];
  if (workersMode === "inline") await startAllWorkers();

  const server = listenOrFail(buildApp(), PORT, () => {
    console.log(`Mike backend running on port ${PORT} (workers: ${workersMode})`);
    rootLog().info("process.start", { port: PORT, workersMode });
    if (isDesktopBackend()) {
      // Best effort: a turn loads these itself if this has not finished.
      void Promise.all([
        preloadPiModelLayer(),
        preloadDesktopJournal(),
      ]).catch(() => {});
    }
    void checkSchemaVersion().catch(() => {});
  }, undefined, HOST);

  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    rootLog().info("process.shutdown", { signal });
    const forced = setTimeout(() => process.exit(1), 15_000);
    forced.unref();
    try {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => error ? reject(error) : resolve()),
      );
      // In-flight turns have drained by now: log what they counted.
      flushToolActivity();
      if (workersMode === "inline") {
        await stopAllWorkers();
        // Inline jobs make tool calls too; log what they counted while stopping.
        flushToolActivity();
      }
      await stopExtractionProcess();
      await closeStreamRunCluster();
      // Usage-ledger rows still in flight (issue 015).
      await flushLlmUsage();
      await stopRoleThreads(threads);
      logging.debugSwitches.stop();
      clearTimeout(forced);
      console.log(`Graceful shutdown complete (${signal})`);
      await drainStdout();
      process.exit(0);
    } catch (error) {
      console.error("Graceful shutdown failed", error);
      process.exit(1);
    }
  }
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

void start().catch((error) => {
  void failBoot(error, "startup");
});
