import type { NextConfig } from "next";

/**
 * Content Security Policy for every response.
 *
 * Scripts allow 'unsafe-inline' because Next.js streams page data through inline scripts whose
 * content differs per request, so they cannot be allowed by hash. A per-request nonce would be
 * stricter, but it has to be generated in the proxy and forces every page to render dynamically;
 * it is left for a separate change. 'unsafe-eval' is needed only by React's development build.
 * The application's own styles are CSS module files, but the built-in not-found and error pages
 * use an inline style element and style attributes, so styles also allow 'unsafe-inline'.
 */
function contentSecurityPolicy(isDevelopment: boolean): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${isDevelopment ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    const isProduction = process.env.NODE_ENV === "production";
    const securityHeaders = [
      {
        key: "Content-Security-Policy",
        value: contentSecurityPolicy(process.env.NODE_ENV === "development"),
      },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      // Browsers ignore this header over plain HTTP; it is sent only from production builds so
      // that local development on localhost is never pinned to HTTPS.
      ...(isProduction
        ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }]
        : []),
    ];

    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
