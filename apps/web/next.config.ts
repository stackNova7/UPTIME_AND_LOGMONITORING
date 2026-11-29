import type { NextConfig } from "next";

// The browser talks only to the web origin; /api is proxied to the API so session cookies stay
// first-party. In production a reverse proxy does the same routing.
const API_URL = process.env.API_URL ?? "http://localhost:3000";

const config: NextConfig = {
  async rewrites() {
    return [{ source: "/api/:path*", destination: `${API_URL}/api/:path*` }];
  },
};

export default config;
