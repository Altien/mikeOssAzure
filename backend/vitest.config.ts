import { availableParallelism, totalmem } from "node:os";
import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

// Local worker cap. Vitest's default for `vitest run` is one fork per CPU
// core minus one, so on a 10-12 core laptop a single `pnpm test` starts 9-11
// forks, and running the frontend and backend suites together doubles that.
// That was enough to crash a teammate's laptop. Locally we use at most half
// the cores and at most one worker per 2 GiB of RAM (8 GiB -> 4, 16 GiB -> 8,
// so the core limit applies first). These forks run plain Node and peak around
// 130 MB each. The frontend config allows 4 GiB per worker because its forks
// boot jsdom. CI runners are dedicated machines, so they keep Vitest's
// default. To change the cap for one run, pass `--maxWorkers=<n>` or set
// VITEST_MAX_WORKERS.
const localMaxWorkers = Math.max(
  Math.min(
    Math.floor(availableParallelism() / 2),
    Math.floor(totalmem() / (2 * 1024 ** 3)),
  ),
  1,
);

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    environment: "node",
    // Parser worker mocks remain request-local; isolation tests opt back in.
    // Counts are logged on a timer; lib/toolActivity's own tests and the
    // suites that assert on counts give it a sink instead.
    env: { EXTRACTION_ISOLATION: "off", TOOL_ACTIVITY_COUNTS: "off" },
    maxWorkers: process.env.CI ? undefined : localMaxWorkers,
    globals: false,
    include: ["src/**/*.{test,spec}.ts"],
    setupFiles: ["src/test/setup.ts"],
    // Generous timeouts so cold-start module transform/import latency
    // can't cause spurious timeout failures on a cold CI runner. Warm
    // tests finish in ~1s; this only guards the pathological cold case —
    // it does not mask hangs. (Upstream vitest.config.mts; Pi retry tests
    // legitimately take ~6s of backoff.)
    testTimeout: 20000,
    hookTimeout: 20000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov"],
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/*.spec.ts",
        "src/test/**",
        "src/scripts/**",
        "src/index.ts",
      ],
    },
    clearMocks: true,
    restoreMocks: true,
  },
});
