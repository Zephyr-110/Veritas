"use client";

import type { ReactNode } from "react";
import { Footer, Header } from "@/components/ui";
import { useIsMobile } from "@/components/viewport";
import { MobileShell } from "@/components/mobile/mobile-shell";

export function AppShell({ children }: { children: ReactNode }) {
  const isMobile = useIsMobile();

  if (isMobile) {
    return <MobileShell>{children}</MobileShell>;
  }

  return (
    <>
      <Header />
      <main className="page-width relative z-10 mx-auto min-h-[calc(100vh-8rem)] px-4 py-6">
        {children}
      </main>
      <Footer />
    </>
  );
}
