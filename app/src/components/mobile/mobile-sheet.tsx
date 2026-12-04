"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { cx } from "@/components/ui";
import { useT } from "@/i18n/provider";

const activeSheetHeights = new Map<symbol, number>();

function syncSheetOverlayVars() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (activeSheetHeights.size === 0) {
    delete root.dataset.mobileSheetOpen;
    root.style.removeProperty("--m-sheet-h");
    return;
  }
  root.dataset.mobileSheetOpen = "true";
  let maxHeight = 0;
  activeSheetHeights.forEach((h) => {
    if (h > maxHeight) maxHeight = h;
  });
  if (maxHeight > 0) {
    root.style.setProperty("--m-sheet-h", `${Math.round(maxHeight)}px`);
  } else {
    root.style.removeProperty("--m-sheet-h");
  }
}

export function MobileSheet({
  open,
  onClose,
  title,
  headerRight,
  footer,
  children,
  className,
  backdropClassName,
  testId,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  headerRight?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  className?: string;
  backdropClassName?: string;
  testId?: string;
}) {
  const t = useT();
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const token = Symbol("mobile-sheet");
    const measure = () => {
      const h = panelRef.current?.getBoundingClientRect().height ?? 0;
      activeSheetHeights.set(token, h);
      syncSheetOverlayVars();
    };
    measure();
    const ro =
      typeof ResizeObserver !== "undefined" && panelRef.current
        ? new ResizeObserver(measure)
        : null;
    if (ro && panelRef.current) {
      ro.observe(panelRef.current);
    }
    return () => {
      ro?.disconnect();
      activeSheetHeights.delete(token);
      syncSheetOverlayVars();
    };
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      data-testid={testId}
      role="dialog"
      aria-modal="true"
      className={cx(
        "m-sheet-backdrop fixed inset-0 flex items-end justify-center bg-black/75 backdrop-blur-sm",
        backdropClassName ?? "z-[70]"
      )}
      onClick={onClose}
    >
      <div
        ref={panelRef}
        className={cx(
          "m-sheet-panel panel-float flex max-h-[88dvh] w-full max-w-lg flex-col border-t border-[var(--line)]",
          className
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 flex-col border-b border-[var(--hair)] px-4 pb-3 pt-2.5">
          <div className="mx-auto mb-2.5 h-[3px] w-9 bg-[var(--line)]" aria-hidden="true" />
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 text-[15px] font-semibold text-[var(--ink-strong)]">
              {title}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {headerRight}
              <button
                type="button"
                onClick={onClose}
                aria-label={t("common.close")}
                className="grid h-8 w-8 place-items-center border border-[var(--hair)] bg-[var(--seg-bg)] text-[var(--ink-2)] active:scale-95"
              >
                <X className="h-4 w-4" aria-hidden />
              </button>
            </div>
          </div>
        </div>
        <div className="m-sheet-body min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4">
          {children}
        </div>
        {footer ? (
          <div className="m-safe-pb shrink-0 border-t border-[var(--hair)] bg-[var(--float-bg)] px-4 pt-3">
            {footer}
          </div>
        ) : (
          <div className="m-safe-pb-sm shrink-0" aria-hidden="true" />
        )}
      </div>
    </div>,
    document.body
  );
}
