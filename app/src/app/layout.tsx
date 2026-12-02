import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { AppShell } from "@/components/app-shell";
import { Providers } from "@/components/providers";
import { Ambience } from "@/components/ambience";
import { INTRO_HEAD_SCRIPT } from "@/lib/intro";
import { isMobileUserAgent } from "@/lib/viewport";
import en from "@/locales/en.json";
import "./globals.css";
import "./fonts.css";
import "./mobile.css";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#08080a" },
    { media: "(prefers-color-scheme: light)", color: "#f4f4f6" },
  ],
};

export const metadata: Metadata = {
  metadataBase: new URL("https://veritas.zephyr110.com"),
  title: { default: en.meta.title, template: "%s | Veritas" },
  openGraph: {
    type: "website", siteName: "Veritas", title: en.meta.title, description: en.meta.description,
    images: [{ url: "/og.png", width: 1200, height: 630, alt: "Veritas prediction market on Solana Devnet" }],
  },
  twitter: {
    card: "summary_large_image", title: en.meta.title, description: en.meta.description, images: ["/og.png"],
  },
  description: en.meta.description,
  icons: { icon: "/favicon.svg" },
};

const THEME_HEAD_SCRIPT =
  "try{var t=localStorage.getItem('veritas-theme');if(t==='light'||t==='dark'){document.documentElement.dataset.theme=t;document.documentElement.style.colorScheme=t}}catch(e){}";
const LOCALE_HEAD_SCRIPT =
  "try{var q=new URLSearchParams(location.search).get('lang');var s=localStorage.getItem('veritas.locale');var l=(q==='en'||q==='zh')?q:(s==='en'||s==='zh')?s:(/^zh\\b/i.test(navigator.language||'')?'zh':'en');document.documentElement.lang=l==='zh'?'zh-CN':'en';document.documentElement.dataset.locale=l}catch(e){}";

export default async function RootLayout({ children }: { children: ReactNode }) {
  let initialIsMobile = false;
  try {
    const hdrs = await headers();
    initialIsMobile = isMobileUserAgent(
      hdrs.get("user-agent"),
      hdrs.get("sec-ch-ua-mobile")
    );
  } catch {
    initialIsMobile = false;
  }

  const headScript = [THEME_HEAD_SCRIPT, LOCALE_HEAD_SCRIPT, INTRO_HEAD_SCRIPT].join("");
  return (
    <html
      lang="en"
      data-theme="dark"
      data-viewport={initialIsMobile ? "mobile" : "desktop"}
      suppressHydrationWarning
    >
      <head>
        <link
          rel="preload"
          href="/fonts/newsreader/newsreader-latin-600-normal.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        <script dangerouslySetInnerHTML={{ __html: headScript }} />
      </head>
      <body className="relative font-sans antialiased">
        <Ambience />
        <Providers initialIsMobile={initialIsMobile}>
          <AppShell>{children}</AppShell>
        </Providers>
      </body>
    </html>
  );
}
