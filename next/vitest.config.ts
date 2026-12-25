import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"

const source = (path: string) => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  resolve: {
    // The tests use the package by the name its users do.
    alias: [{ find: /^@effect-browser\/browserbase$/, replacement: source("./src/index.ts") }]
  },
  test: { include: ["test/**/*.test.ts"] }
})
