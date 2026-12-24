import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.{test,spec}.{ts,tsx}"],
    globalSetup: ["src/disk-ready.testkit.ts"],
  },
});
