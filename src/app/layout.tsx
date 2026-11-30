import type { Metadata } from "next";
import { connection } from "next/server";

import { site } from "@/lib/site";

import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: site.productName,
    template: `%s · ${site.productName}`,
  },
  description: "Early application foundation for an HR knowledge and operations platform.",
};

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // Every page renders per request, so Next.js can add the request's CSP nonce to its scripts;
  // a page prerendered at build time would carry no nonce and its scripts would be blocked.
  await connection();

  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
