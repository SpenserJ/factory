import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => ({
  test: {
    environment: "node",
    include: mode === "demos" ? ["test/demos/*.test.ts"] : ["**/*.spec.{ts,tsx}", "test/*.test.ts"],
    maxWorkers: process.env.TEST_CONCURRENCY ? Number(process.env.TEST_CONCURRENCY) : undefined,
    testTimeout: process.env.FACTORY_DEMO_DIR ? 180000 : 30000,
    exclude: [...configDefaults.exclude, "dist/**", ".factory-dev/**", ...(mode === "demos" ? [] : ["test/demos/**"])],
  },
}));
