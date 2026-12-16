import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The console binary serves the built files and owns /api and /mcp. In development, run the
// binary on its usual port and `npm run dev` here: Vite serves the page and passes the rest on.
const console = process.env.CONSOLE_URL || "http://127.0.0.1:3303";

export default defineConfig({
  plugins: [react()],
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: console, changeOrigin: false },
      "/mcp": { target: console, changeOrigin: false },
      "/.well-known": { target: console, changeOrigin: false },
    },
  },
});
