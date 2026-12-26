import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["tests/js/*.test.js"],
    coverage: {
      provider: "v8",
      include: ["src/extension/*.js", "src/helper/*.js"],
      thresholds: { lines: 90, branches: 90, functions: 90, statements: 90 },
    },
  },
});
