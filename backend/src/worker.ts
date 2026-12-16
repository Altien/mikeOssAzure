// Standalone worker entrypoint — run background workers as their own
// process, container, or machine:
//
//   node dist/worker.js            (prod)
//   npx tsx src/worker.ts          (dev)
//
// Pair it with WORKERS_MODE=none on the API process so work runs exactly
// once. Scale-out is safe by construction: BullMQ partitions work per
// connection, and the DB queue's claim is FOR UPDATE SKIP LOCKED — N worker
// processes divide the jobs, never duplicate them.

// Load backend/.env before worker initialization, including bare-metal split
// deployments where settings are not injected by a container runtime.
import "dotenv/config";
import "./telemetry";
import { installProcessGuards } from "./lib/processGuards";
installProcessGuards();
// Dev divergence (sync-log: 86549414): upstream's src/instrument.ts hook.
import { installErrorLogRedaction } from "./lib/log";
installErrorLogRedaction();
import { installStructuredLogging } from "./lib/logging/install";
const logging = installStructuredLogging({ proc: "worker" });
// Dev divergence (sync-log: b625334f): dev's structured root logger is
// imported as rootLog so upstream's central line logger keeps the name `log`.
import { log as rootLog } from "./lib/logging/root";
import { readTenantDebugSwitches } from "./lib/logging/tenantDebugStore";
import { extractionLauncherWarnings } from "./lib/runtimeConfig";
import { startAllWorkers, stopAllWorkers } from "./workerRuntime";
import { flushSentry, reportError } from "./lib/observability/sentry";
import { initSentry } from "./lib/observability/sentry";
import { runtimeSentrySettings } from "./lib/observability/sentrySettings";
import { flushToolActivity } from "./lib/toolActivity";
import { drainStdout, log, tpl } from "./lib/log";

// The Postgres poller unrefs its timers so an inline API can shut down
// naturally. A standalone worker must retain a live event-loop reference.
const keepAlive = setInterval(() => {}, 60_000);
// Extraction jobs run the parser here when the API runs WORKERS_MODE=none.
for (const warning of extractionLauncherWarnings()) {
    log.warn(tpl`[extraction] ${warning}`);
}
void runtimeSentrySettings(["backend"]).then(({ backend }) => {
    process.env.SENTRY_DSN = backend;
    initSentry("worker");
    return startAllWorkers(undefined, { apiInProcess: false });
}).then(() => {
    logging.debugSwitches.start(readTenantDebugSwitches);
    console.log("Mike worker process running");
    rootLog().info("process.start", {});
}).catch((error) => {
    console.error("Worker initialization failed", error);
    clearInterval(keepAlive);
    process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(keepAlive);
    rootLog().info("process.shutdown", { signal });
    logging.debugSwitches.stop();
    console.log(`Worker shutting down gracefully (${signal})`);
    const forceExit = setTimeout(() => {
        console.error("Worker graceful shutdown timed out — forcing exit");
        process.exit(1);
    }, 15_000);
    forceExit.unref();
    try {
        await stopAllWorkers();
        flushToolActivity();
        await drainStdout();
        await flushSentry();
        process.exit(0);
    } catch (err) {
        reportError(err, { tags: { component: "worker-shutdown" } });
        console.error("Error during worker shutdown", err);
        await flushSentry();
        process.exit(1);
    }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
