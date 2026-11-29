import path from "node:path";
import type { NextConfig } from "next";

// The browser talks only to the web origin; /api is proxied to the API so session cookies stay
// first-party. Next evaluates the rewrite target at build time, so API_URL is a build argument in
// Docker. In production a reverse proxy does the same routing.
const API_URL = process.env.API_URL ?? "http://localhost:3000";

const config: NextConfig = {
  // Self-contained server for the Docker image; the trace root is the monorepo root so workspace
  // files are included.
  output: "standalone",
  outputFileTracingRoot: path.join(import.meta.dirname, "../.."),
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_URL}/api/:path*` }];
  },
};

export default config;
