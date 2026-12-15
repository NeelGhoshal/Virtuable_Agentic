import { defineConfig } from "vite";
import { resolve } from "node:path";

/**
 * Chrome MV3 content scripts run as classic scripts, not ES modules,
 * so content.js must be bundled as a self-contained IIFE with no external imports.
 */
export default defineConfig({
  publicDir: false,
  build: {
    outDir: "dist",
    emptyOutDir: false,
    lib: {
      entry: resolve(__dirname, "src/content/index.ts"),
      name: "VirtuableContent",
      formats: ["iife"],
      fileName: () => "content.js",
    },
  },
});
