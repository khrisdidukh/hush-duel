import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Served from https://khrisdidukh.github.io/hush-duel/
export default defineConfig({
  base: process.env.VITE_BASE ?? "/hush-duel/",
  plugins: [react()],
  build: { target: "es2022", chunkSizeWarningLimit: 1200 },
  server: { fs: { allow: [".."] } }, // shared/rules.ts lives next to the contracts
});
