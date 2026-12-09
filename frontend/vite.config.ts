import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Proxy /api to the core service so the browser stays same-origin (no CORS needed).
const target = process.env.API_URL ?? "http://localhost:3000";

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    // Bind-mounted files in Docker don't always emit change events; poll when asked to.
    watch: process.env.VITE_USE_POLLING === "true" ? { usePolling: true, interval: 300 } : undefined,
    proxy: { "/api": { target, changeOrigin: true } },
  },
});
