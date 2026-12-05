// Everything that processes background work, bundled behind one start/stop
// pair so the SAME code can run in any of three homes:
//
//   1. a worker_thread inside the API process (the default — background work
//      stays off the main event loop even on a single-box deployment),
//   2. inline on the API process's main thread (WORKERS_MODE=inline — the
//      pre-thread behavior, kept as an escape hatch),
//   3. a standalone worker process (src/worker.ts; WORKERS_MODE=none on the
//      API side) — a separate container or machine pointed at the same
//      Postgres/Redis. This is the path to dedicated worker hardware: same
//      image, different command, zero code changes.
//
// Contents: the BullMQ workers (driver-gated), the DB-queue runner, the
// stale-work reaper, and the workflow catalog boot sync.

import { anyWorkerEnabled, startWorkers, stopWorkers } from "./workers";
import { startDbJobRunner, stopDbJobRunner } from "./lib/dbq/runner";
import {
    DB_JOB_HANDLERS,
    DB_JOB_FAILURE_HOOKS,
    MCP_TOKEN_REFRESH_WINDOW_MS,
} from "./jobs/registry";
import { enqueueDbJob } from "./lib/dbq/enqueue";
import { runModelCatalogueSweep, runStaleWorkSweep } from "./jobs/maintenance";
import { startUploadProcessingWorkers } from "./modules/uploads/uploads.service";
import { uploadProcessingConfiguration } from "./lib/runtimeConfig";
import { createPlatformSupabase, createServerSupabase } from "./lib/supabase";
import { ensureInstallTenant, runWithTenant } from "./lib/tenantContext";
import { initServerSessionKeys } from "./lib/serverSession";
import { initDownloadSigningSecret } from "./lib/downloadTokens";
import { initStorage } from "./lib/storage";
import { initManifestSigningKey, manifestPublicKey } from "./lib/manifestSigning";
import { enforceDocumentLifecycleMigration } from "./lib/dbq/lifecycleGuard";
import { reportError } from "./lib/observability/sentry";
import { safeErrorLog } from "./lib/safeError";
import { stopExtractionProcess } from "./lib/extraction/isolated";
import { flushLlmUsage } from "./lib/llm/usage";
import { probeStampRuntime } from "./lib/stampRuntime";
import { createPollFailureGate } from "./lib/observability/pollFailureGate";
import { asReportableError } from "./lib/httpError";
import { log } from "./lib/log";

const SWEEP_INTERVAL_MS = (() => {
    const raw = Number(process.env.STALE_SWEEP_INTERVAL_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60 * 1000;
})();

/** How often to look for MCP OAuth tokens about to expire. */
const MCP_REFRESH_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/**
 * How far past expiry the sweep still bothers. A connector nobody has used
 * for a day is not worth waking the authorization server for every 5 minutes
 * forever — the lazy refresh in oauthBearerToken picks it up the moment the
 * user actually touches it. Without this floor, one abandoned connector with
 * a dead grant re-enqueues a doomed job for the rest of the deployment's life.
 */
const MCP_REFRESH_MAX_EXPIRED_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * One report per failure class per process: an unreachable database fails
 * every 5-minute tick identically, and each tick was its own event
 * (MIKE-BACKEND-E7). The interval is fixed, so the gate's backoff is unused.
 */
const mcpRefreshFailures = createPollFailureGate({
    label: "[mcp-refresh-sweep]",
    baseDelayMs: MCP_REFRESH_SWEEP_INTERVAL_MS,
    maxDelayMs: MCP_REFRESH_SWEEP_INTERVAL_MS,
});

let sweepTimer: ReturnType<typeof setInterval> | null = null;
let initialSweep: ReturnType<typeof setTimeout> | null = null;
let mcpRefreshTimer: ReturnType<typeof setInterval> | null = null;
let modelCatalogueTimer: ReturnType<typeof setInterval> | null = null;
let stopUploadWorker: (() => void) | null = null;

/**
 * Queue a refresh for every MCP OAuth token expiring inside the handler's
 * window. Fully best-effort: this is an optimization over the lazy refresh,
 * so nothing it hits may take the worker runtime down.
 */
async function runMcpTokenRefreshSweep(): Promise<void> {
    // Spans every user's connectors, so the scan runs as the platform; each
    // refresh job is queued as the token's tenant (multi-tenant issue 008),
    // so db_jobs.tenant_id defaults to it and the job runs in that tenant.
    const db = createPlatformSupabase();
    const now = Date.now();
    const { data, error } = await db
        .from("user_mcp_oauth_tokens")
        .select("connector_id, tenant_id, expires_at")
        .not("expires_at", "is", null)
        .not("encrypted_refresh_token", "is", null)
        .lt("expires_at", new Date(now + MCP_TOKEN_REFRESH_WINDOW_MS).toISOString())
        .gt("expires_at", new Date(now - MCP_REFRESH_MAX_EXPIRED_AGE_MS).toISOString());
    // Keep the PostgREST object as the cause: supabase-js puts the network
    // errno in `details`, which `new Error(error.message)` dropped.
    if (error) throw asReportableError(error, runMcpTokenRefreshSweep);

    for (const row of (data ?? []) as { connector_id: string; tenant_id: string }[]) {
        if (!row.connector_id || !row.tenant_id) continue;
        // One live job per connector: overlapping sweeps, and several
        // replicas sweeping at once, collapse into a single refresh.
        await runWithTenant({ tenantId: row.tenant_id }, () =>
            enqueueDbJob(createServerSupabase(), {
                kind: "mcp.refresh_token",
                payload: { connectorId: row.connector_id },
                dedupeKey: `mcp.refresh:${row.connector_id}`,
                maxAttempts: 3,
            }));
    }
}
export type WorkerRole = "jobs" | "uploads";
export const WORKER_ROLES: readonly WorkerRole[] = ["jobs", "uploads"];
let started = false;

/** Start every background worker (idempotent). */
export async function startAllWorkers(
    roles: readonly WorkerRole[] = WORKER_ROLES,
    // False for the standalone worker process (src/worker.ts): the API runs
    // elsewhere, so nothing in this process announces a queued upload.
    options: { apiInProcess?: boolean } = {},
): Promise<void> {
    if (started) return;
    await enforceDocumentLifecycleMigration();
    await probeStampRuntime();
    // Multi-tenant phase 1: a standalone worker may start before the API, and
    // job rows default their tenant_id from the context.
    await ensureInstallTenant(createPlatformSupabase());
    // Worker threads have independent module caches. The API's Key Vault
    // warm-up cannot initialize this process's signing or session state.
    await initServerSessionKeys();
    await initDownloadSigningSecret();
    await initStorage();
    await initManifestSigningKey();
    manifestPublicKey();
    // Startup probes of the queue schema are cross-tenant.
    const db = createPlatformSupabase();
    const { error: tableError } = await db.from("db_jobs").select("id").limit(0);
    if (tableError) throw new Error("DB job schema is unavailable");
    const { error: claimError } = await db.rpc("claim_db_jobs", { p_limit: 0, p_stale_seconds: 600 });
    if (claimError) throw new Error("DB job claim RPC is unavailable");
    const missingJob = "00000000-0000-4000-8000-000000000000";
    const missingClaim = "00000000-0000-4000-8000-000000000001";
    const { error: renewError } = await db.rpc("renew_db_job", {
        p_id: missingJob, p_attempts: 0, p_claim_token: missingClaim,
    });
    if (renewError) throw new Error("DB job renewal RPC is unavailable");
    const { error: finishError } = await db.rpc("finish_db_job", {
        p_id: missingJob, p_attempts: 0, p_claim_token: missingClaim,
        p_status: "done", p_last_error: null, p_result: null, p_run_at: null,
    });
    if (finishError) throw new Error("DB job terminal RPC is unavailable");

    if (roles.includes("uploads")) {
    // Upload-session processing: lease-based claims over Postgres, so any
    // number of runtimes can poll concurrently without double-processing.
    const uploadProcessing = uploadProcessingConfiguration();
    stopUploadWorker = startUploadProcessingWorkers({
        ...uploadProcessing,
        hearsQueueSignal: options.apiInProcess !== false,
    });
    console.log(
        `Upload processing started with ${uploadProcessing.concurrency} workers ` +
            `and a ${uploadProcessing.maxRunningPerUser}-job per-user cap`,
    );
    }
    if (!roles.includes("jobs")) { started = true; return; }

    // BullMQ workers: conversion/extraction when their flags are on, plus
    // the app-jobs delivery worker — all only when the Redis driver is
    // active (the registry's `enabled` predicates gate this).
    if (anyWorkerEnabled()) {
        startWorkers();
    }

    // The DB queue runs in every deployment (fast delivery when Redis is
    // up, poll-driven otherwise) — see lib/dbq/runner.ts.
    startDbJobRunner(DB_JOB_HANDLERS, DB_JOB_FAILURE_HOOKS);


    // Stale-work reaper: a crash between "status = processing/generating"
    // and the finalizing write strands rows in a transient state forever —
    // nothing else owns them. Sweep shortly after boot (crash recovery) and
    // on an interval.
    const runSweep = () =>
        void runStaleWorkSweep(createPlatformSupabase())
            .then(({ documents, cells }) => {
                if (documents || cells)
                    log.warn("stale-sweep", "flipped", { documents, cells });
            })
            .catch((err) => {
                reportError(err, { tags: { component: "stale-sweep" } });
                console.warn("[stale-sweep] failed", safeErrorLog(err));
            });
    initialSweep = setTimeout(runSweep, 30_000);
    initialSweep.unref();
    sweepTimer = setInterval(runSweep, SWEEP_INTERVAL_MS);
    sweepTimer.unref();

    // MCP OAuth tokens: renew the ones about to expire on this schedule
    // rather than inside whichever request first trips over the expiry. The
    // lazy refresh in lib/mcp/oauth.ts stays as the last line of defense.
    const runMcpRefresh = () =>
        void runMcpTokenRefreshSweep()
            .then(() => mcpRefreshFailures.success())
            .catch((thrown) => {
                const error = asReportableError(thrown);
                if (mcpRefreshFailures.failure(error).report) {
                    reportError(error, { tags: { component: "mcp-refresh-sweep" } });
                    // Dev: log a sanitized copy at warn (the console bridge files console.error).
                    console.warn("[mcp-refresh-sweep] failed", safeErrorLog(error));
                }
            });
    mcpRefreshTimer = setInterval(runMcpRefresh, MCP_REFRESH_SWEEP_INTERVAL_MS);
    mcpRefreshTimer.unref();
    let catalogueSweepRunning = false;
    modelCatalogueTimer = setInterval(() => {
        if (catalogueSweepRunning) return;
        catalogueSweepRunning = true;
        void runModelCatalogueSweep().catch((error) => {
            reportError(error, { tags: { operation: "maintenance.model_catalog" } });
        }).finally(() => { catalogueSweepRunning = false; });
    }, 30_000);
    modelCatalogueTimer.unref();
    started = true;
}

/** Stop everything gracefully; safe to call more than once. */
export async function stopAllWorkers(): Promise<void> {
    if (initialSweep) clearTimeout(initialSweep);
    if (sweepTimer) clearInterval(sweepTimer);
    if (mcpRefreshTimer) clearInterval(mcpRefreshTimer);
    if (modelCatalogueTimer) clearInterval(modelCatalogueTimer);
    initialSweep = null;
    sweepTimer = null;
    mcpRefreshTimer = null;
    modelCatalogueTimer = null;
    if (stopUploadWorker) {
        stopUploadWorker();
        stopUploadWorker = null;
    }
    await stopWorkers();
    await stopDbJobRunner();
    await stopExtractionProcess();
    // Usage-ledger rows still in flight from background model calls (015).
    await flushLlmUsage();
    started = false;
}
