import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: { index: "src/index.ts" },
    format: ["esm", "cjs"],
    dts: true,
    sourcemap: true,
    clean: true,
    target: "es2022",
    platform: "browser",
    external: ["effector", "valibot"],
    esbuildOptions(options, context) {
      // The CJS build cannot use `import.meta.url`; the voice layer then asks
      // for an explicit workerUrl/workerFactory instead of crashing.
      if (context.format === "cjs") {
        options.define = {
          ...(options.define ?? {}),
          "import.meta.url": "undefined",
        };
      }
    },
  },
  {
    // Self-contained worker: transformers.js is inlined, its wasm and the
    // whisper weights are fetched at runtime from the CDN.
    entry: { "voice-worker": "src/voice/worker.ts" },
    format: ["esm"],
    dts: false,
    sourcemap: false,
    minify: true,
    target: "es2022",
    platform: "browser",
    noExternal: ["@huggingface/transformers"],
    esbuildOptions(options) {
      options.external = [
        ...(options.external ?? []),
        "onnxruntime-node",
        "sharp",
        "fs",
        "path",
        "os",
        "url",
      ];
    },
  },
]);
