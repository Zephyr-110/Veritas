"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { MOBILE_MEDIA_QUERY } from "@/lib/viewport";

const ViewportContext = createContext<boolean>(false);

export function ViewportProvider({
  initialIsMobile = false,
  children,
}: {
  initialIsMobile?: boolean;
  children: ReactNode;
}) {
  const [isMobile, setIsMobile] = useState<boolean>(initialIsMobile);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(MOBILE_MEDIA_QUERY);
    const sync = () => {
      setIsMobile(mq.matches);
    };
    sync();
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    document.documentElement.dataset.viewport = isMobile ? "mobile" : "desktop";
  }, [isMobile]);

  return <ViewportContext.Provider value={isMobile}>{children}</ViewportContext.Provider>;
}

/**
 * Returns true when rendering the dedicated mobile web layout (< 768px).
 * Defaults to `false` outside ViewportProvider (preserving desktop & unit tests).
 */
export function useIsMobile(): boolean {
  return useContext(ViewportContext);
}
