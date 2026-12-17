import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

function buildConnectSrc(): string {
  const sources = new Set<string>(["'self'"]);
  const rawSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();

  if (rawSupabaseUrl) {
    try {
      const parsed = new URL(rawSupabaseUrl);
      sources.add(parsed.origin);
      const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
      sources.add(`${wsProtocol}//${parsed.host}`);
    } catch {
      sources.add("https://*.supabase.co");
      sources.add("wss://*.supabase.co");
    }
  } else {
    sources.add("https://*.supabase.co");
    sources.add("wss://*.supabase.co");
  }

  return Array.from(sources).join(" ");
}

const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self' data:",
  `connect-src ${buildConnectSrc()}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: contentSecurityPolicy },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Strict-Transport-Security",
    value: "max-age=63072000; includeSubDomains",
  },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
];

const nextConfig: NextConfig = {
  /* config options here */
  poweredByHeader: false,
  cacheComponents: true,
  partialPrefetching: true,
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
