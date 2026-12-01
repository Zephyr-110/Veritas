"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { INTRO_FULL_CLASS, INTRO_T0_ATTR, armReturnIntro } from "@/lib/intro";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/** Curtain fade (1450–1900ms) and wordmark tail dissolve (1750–1900ms) both complete at 1900ms. */
export const INTRO_STAGE_END_MS = 1900;

function readAnimElapsedMs(el: Element | null): number | null {
  if (!el || typeof el.getAnimations !== "function") return null;
  const anim = el.getAnimations()[0];
  if (!anim || anim.currentTime == null) return null;
  const raw = anim.currentTime;
  const ms = typeof raw === "number" ? raw : Number((raw as CSSUnitValue).value);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function measureElapsedMs(curtainEl: Element | null): number {
  const fromAnim = readAnimElapsedMs(curtainEl);
  if (fromAnim !== null) return fromAnim;
  const raw = document.documentElement.getAttribute(INTRO_T0_ATTR);
  const t0 = raw != null ? Number(raw) : NaN;
  return Number.isFinite(t0) ? Math.max(0, performance.now() - t0) : 0;
}

/**
 * Full-tier first-load curtain + centered Newsreader 600 "Veritas" wordmark stage.
 * All motion (0–250ms fade-in, 900–1050ms quiet beat, 1050–1750ms -14px→0 micro-sink,
 * 1450–1900ms curtain dissolve & 1750–1900ms wordmark dissolve) runs purely on the CSS
 * compositor thread from frame 0, with zero dependency on React hydration timing.
 *
 * Rendered as the first child of HomePage so SPA returns arm `html.intro-lite` in a
 * layout effect before sibling `PricePanel` and `MarketTable` row cascades execute.
 */
export function HomeIntroStage() {
  const [done, setDone] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const curtainRef = useRef<HTMLDivElement>(null);

  useIsomorphicLayoutEffect(() => {
    const root = document.documentElement;
    if (!root.classList.contains(INTRO_FULL_CLASS)) {
      armReturnIntro();
      setDone(true);
      return;
    }

    if (
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      setDone(true);
      return;
    }

    const stageEl = stageRef.current;
    const curtainEl = curtainRef.current;
    if (!stageEl || stageEl.style.display === "none") {
      setDone(true);
      return;
    }

    const elapsed = measureElapsedMs(curtainEl);
    if (elapsed >= INTRO_STAGE_END_MS) {
      setDone(true);
      return;
    }

    let cancelled = false;
    const finishStage = () => {
      if (!cancelled) setDone(true);
    };

    const anims =
      typeof stageEl.getAnimations === "function"
        ? stageEl
            .getAnimations({ subtree: true })
            .filter((a) => String((a as CSSAnimation).animationName ?? "").startsWith("intro-"))
        : [];

    if (anims.length) {
      void Promise.allSettled(anims.map((a) => a.finished)).then(finishStage);
    }

    const remainingMs = Math.max(0, Math.ceil(INTRO_STAGE_END_MS - elapsed) + (anims.length ? 40 : 0));
    const timerId = window.setTimeout(finishStage, remainingMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, []);

  if (done) return null;

  return (
    <div ref={stageRef} className="intro-stage" aria-hidden="true" suppressHydrationWarning>
      <div ref={curtainRef} className="intro-curtain" />
      <div className="intro-wordmark-wrap">
        <span className="intro-wordmark">
          <span className="intro-wordmark-glyph">Veritas</span>
        </span>
      </div>
    </div>
  );
}
