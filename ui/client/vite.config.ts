import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

import { serverEnv, swarmRoot } from "../../engine/config.ts";
import { clientToken, devClientPort, isLoopbackAddress, serverUrl, wasForwarded } from "../../engine/server-config.ts";

// In dev we proxy /api and /health to the UI server so that EventSource
// (which must be same-origin) works without CORS gymnastics. The server's
// address comes from the same settings it uses: HOST/PORT (or SWARM_API) in
// the environment, else `server` in the swarm config.

// The data directory: it holds `.swarm/` (and so the server's token file and the config).
// SWARM_DATA_DIR (or its earlier name SWARM_ROOT), else the checkout.
const SWARM_ROOT = process.env.SWARM_DATA_DIR?.trim() || process.env.SWARM_ROOT ? swarmRoot() : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const SERVER_ENV = serverEnv(process.env, { root: SWARM_ROOT });
const SERVER = serverUrl(SERVER_ENV);

const LOCAL_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The API needs a bearer token. The proxy adds it to the requests it forwards,
 * so the token never reaches the browser and no page script can read it. It is
 * only added for a request that came over loopback, to a loopback Host name
 * (not a DNS-rebinding name), and that the browser marks same-origin (or does
 * not mark at all: curl, old browsers). A page on another site or another
 * localhost port therefore cannot make authenticated requests through here.
 * The server still checks the forwarded Origin header itself.
 */
function mayCarryToken(req: { headers: Record<string, string | string[] | undefined>; socket: { remoteAddress?: string } }): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  // Relayed by a proxy, a tunnel or a port forward: it arrives from loopback but did not start here.
  if (wasForwarded(req.headers)) return false;
  const host = String(req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
  if (!LOCAL_NAMES.has(host)) return false;
  const site = req.headers["sec-fetch-site"];
  return site === undefined || site === "same-origin" || site === "none";
}

/** The checkout: the client code of installed packs lives under its packs/ (found by a glob in src/moduleRegistry.tsx). */
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export default defineConfig({
  plugins: [react()],
  // A pack's client code is outside this package: it gets the same copy of React as the app.
  resolve: { dedupe: ["react", "react-dom"] },
  server: {
    // Only the client's own code and installed packs' client code are served as files. Never the data
    // directory (the server token and stored secrets live there), nor git metadata or env files.
    fs: {
      allow: [path.resolve(REPO, "ui/client"), path.resolve(REPO, "packs"), path.resolve(REPO, "node_modules")],
      deny: [".env", ".env.*", "*.{crt,pem,key}", "**/.git/**", "**/.swarm/**"],
    },
    // Loopback only: this dev server forwards authenticated API calls.
    host: "127.0.0.1",
    // SWARM_CLIENT_PORT, else `server.clientPort` in the swarm config, default 5173. strictPort: the server allows this origin, so another port would be refused.
    port: devClientPort(SERVER_ENV),
    strictPort: true,
    proxy: {
      "/api": {
        target: SERVER,
        changeOrigin: true,
        // SSE: keep the connection open, don't buffer.
        ws: false,
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq, req) => {
            // Never forward a client-supplied credential in place of ours.
            proxyReq.removeHeader("authorization");
            const token = mayCarryToken(req) ? clientToken(SWARM_ROOT) : undefined;
            if (token) proxyReq.setHeader("authorization", `Bearer ${token}`);
          });
        },
      },
      "/health": {
        target: SERVER,
        changeOrigin: true,
      },
    },
  },
});
