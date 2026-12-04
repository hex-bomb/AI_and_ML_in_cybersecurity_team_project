import { defineConfig } from "vitest/config";

export default defineConfig({
  // `@vitest-environment jsdom` is opted in per file; the rest run in node.
  esbuild: { jsx: "automatic" },
});
