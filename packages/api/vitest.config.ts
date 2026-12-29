import { defineConfig } from "vitest/config";

const bunIntegration = [
  "**/bun-lifecycle.integration.test.ts",
  "**/operation-schemas.integration.test.ts",
];

export default defineConfig({
  test: {
    passWithNoTests: true,
    coverage: {
      enabled: false,
      provider: "v8",
      clean: false,
      include: ["src/**/*.ts"],
      reporter: ["text", "lcov"],
      reportsDirectory: "coverage",
    },
    projects: [
      {
        test: {
          name: "integration",
          include: ["**/*.integration.test.ts"],
          exclude: bunIntegration,
        },
      },
      { test: { name: "bun-integration", include: bunIntegration } },
      {
        test: {
          name: "unit",
          include: ["**/*.unit.test.ts"],
        },
      },
    ],
  },
});
