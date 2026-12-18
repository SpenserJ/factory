import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["**/*.spec.{ts,tsx}"],
    exclude: [...configDefaults.exclude, "dist/**", ".factory-dev/**"],
  },
});
