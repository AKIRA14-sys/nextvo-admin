import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          // microphone=() is an empty allowlist, which disables the microphone for this page
          // as well as for every embedder — not only third parties. That is why the call
          // screen could not capture audio no matter what the browser's site settings said:
          // the app refused before the browser was asked. `self` permits the origin and
          // still refuses every frame that embeds it.
          { key: "Permissions-Policy", value: "camera=(), microphone=(self), geolocation=()" },
        ],
      },
      {
        // Re-closed everywhere except the call screen: the microphone should be available
        // where the feature is and nowhere else. Next merges matching blocks with the last
        // value winning, so together these patterns must cover every non-call route.
        source: "/((?!zenitsu).*)",
        headers: [{ key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" }],
      },
    ];
  },
};

export default nextConfig;
