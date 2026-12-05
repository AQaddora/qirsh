import { defineConfig } from "vitest/config";

// Logins hash passwords with scrypt and the contract tests run solc: allow for slow or busy CI machines.
export default defineConfig({ test: { include: ["test/**/*.test.ts"], testTimeout: 30_000 } });
