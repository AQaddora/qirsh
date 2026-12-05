import { defineConfig } from "vitest/config";

// The timeouts are generous on purpose: password hashing, solc and the JavaScript EVM are CPU-bound, and on a busy
// machine the 5 s default fails tests that are correct. No test's result depends on wall-clock time.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 60_000, hookTimeout: 240_000 } });
