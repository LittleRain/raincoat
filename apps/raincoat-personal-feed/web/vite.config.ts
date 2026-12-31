import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

function normalizeBasePath(raw?: string): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

export default defineConfig({
  base: normalizeBasePath(process.env.VITE_BASE_PATH),
  plugins: [react()],
  server: { host: "0.0.0.0", proxy: { "/api": "http://127.0.0.1:3737" } },
  build: { outDir: "dist" },
});
