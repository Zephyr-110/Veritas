"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  INTRO_ABORT_EVENT,
  INTRO_FULL_CLASS,
  INTRO_READY_EVENT,
  INTRO_T0_ATTR,
  INTRO_WAIT_CLASS,
  armReturnIntro,
  computeFlightSchedule,
} from "@/lib/intro";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export const WORDMARK_FLIGHT_START_MS = 1000;
export const WORDMARK_FLIGHT_DUR_MS = 1100;
export const WORDMARK_FLIGHT_END_MS = 2100;
export const WORDMARK_HANDOFF_START_MS = 2100;
export const WORDMARK_HANDOFF_DUR_MS = 100;
export const WORDMARK_HANDOFF_END_MS = 2200;
export const WORDMARK_MOBILE_DUR_MS = 600;
export const WORDMARK_MOBILE_END_MS = 1600;
export const CURTAIN_END_MS = 1850;

const FLIGHT_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const LINEAR_EASING = "cubic-bezier(0, 0, 1, 1)";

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
 * Full-tier first-load curtain + Newsreader 600 "Veritas" wordmark FLIP flight.
 * Supports two-phase stage-ready startup (`html.intro-wait` -> `html.intro-full`):
 * if React hydrates while the head bootstrap is still waiting for Newsreader 600,
 * this stage stays mounted and adopts the compositor flight handle on `veritas:intro-ready`
 * (or unmounts cleanly on `veritas:intro-abort`).
 * Also arms the lite tier on SPA returns to "/" before sibling data rows run.
 */
export function HomeIntroStage() {
  const [done, setDone] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const curtainRef = useRef<HTMLDivElement>(null);
  const wordmarkRef = useRef<HTMLSpanElement>(null);

  useIsomorphicLayoutEffect(() => {
    const root = document.documentElement;
    const isWait = root.classList.contains(INTRO_WAIT_CLASS);
    const isFull = root.classList.contains(INTRO_FULL_CLASS);
    if (!isWait && !isFull) {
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
    const wordmarkEl = wordmarkRef.current;
    if (!stageEl || !wordmarkEl) {
      setDone(true);
      return;
    }

    let cancelled = false;
    const timers: number[] = [];
    const anims: Animation[] = [];
    let detachWaitListeners: (() => void) | null = null;
    let adoptedFlight = false;

    const scheduleTimer = (fn: () => void, ms: number) => {
      const id = window.setTimeout(fn, Math.max(0, Math.ceil(ms)));
      timers.push(id);
      return id;
    };

    const finishStage = () => {
      if (!cancelled) setDone(true);
    };

    const adoptExistingFlight = (): boolean => {
      const existingFlight = window.__veritasIntroFlight;
      if (!existingFlight) return false;
      adoptedFlight = true;
      stageEl.classList.add("intro-stage--hydrated");
      if (existingFlight.done || stageEl.style.display === "none") {
        finishStage();
        return true;
      }
      const elapsed = measureElapsedMs(curtainEl);
      if (existingFlight.anims.length >= 2) {
        void Promise.allSettled(existingFlight.anims.map((a) => a.finished)).then(finishStage);
      }
      scheduleTimer(finishStage, Math.max(0, existingFlight.doneAt - elapsed + 40));
      return true;
    };

    const startFallbackFlight = () => {
      if (cancelled || adoptExistingFlight()) return;
      // Batch all layout reads before issuing WAAPI writes to prevent layout thrashing.
      const startRect = wordmarkEl.getBoundingClientRect();
      const targetEl = document.querySelector(".header-brand .brand-word");
      const targetRect = targetEl ? targetEl.getBoundingClientRect() : null;
      const elapsed = measureElapsedMs(curtainEl);

      stageEl.classList.add("intro-stage--hydrated");

      const canAnimate = typeof wordmarkEl.animate === "function";
      const hasTarget = Boolean(
        targetRect && targetRect.width > 0 && targetRect.height > 0 && startRect.width > 0
      );

      if (hasTarget && targetRect) {
        if (elapsed >= WORDMARK_HANDOFF_START_MS) {
          finishStage();
          return;
        }
        if (!canAnimate) {
          scheduleTimer(finishStage, WORDMARK_HANDOFF_END_MS - elapsed);
          return;
        }

        const scale = targetRect.width / startRect.width;
        const dx =
          targetRect.left + targetRect.width / 2 - (startRect.left + startRect.width / 2);
        const dy =
          targetRect.top + targetRect.height / 2 - (startRect.top + startRect.height / 2);
        const endTransform = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;

        const sched = computeFlightSchedule(elapsed);

        const flightAnim = wordmarkEl.animate(
          [
            { transform: "translate3d(0, 0, 0) scale(1)" },
            { transform: endTransform },
          ],
          {
            delay: sched.flightDelay,
            duration: sched.flightDuration,
            easing: FLIGHT_EASING,
            fill: "forwards",
          }
        );
        const fadeAnim = wordmarkEl.animate(
          [{ opacity: 1 }, { opacity: 0 }],
          {
            delay: sched.handoffDelay,
            duration: sched.handoffDuration,
            easing: LINEAR_EASING,
            fill: "forwards",
          }
        );
        anims.push(flightAnim, fadeAnim);

        void fadeAnim.finished.then(finishStage, () => undefined);
        scheduleTimer(
          finishStage,
          Math.max(
            sched.handoffDelay + sched.handoffDuration + 40,
            CURTAIN_END_MS - elapsed + 40
          )
        );
      } else {
        if (elapsed >= CURTAIN_END_MS) {
          finishStage();
          return;
        }
        if (canAnimate && elapsed < WORDMARK_MOBILE_END_MS) {
          const exitDelay = Math.max(0, WORDMARK_FLIGHT_START_MS - elapsed);
          const exitDuration =
            elapsed <= WORDMARK_FLIGHT_START_MS
              ? WORDMARK_MOBILE_DUR_MS
              : Math.max(150, WORDMARK_MOBILE_END_MS - elapsed);
          const exitAnim = wordmarkEl.animate(
            [
              { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
              { opacity: 0, transform: "translate3d(0, -18px, 0) scale(0.92)" },
            ],
            {
              delay: exitDelay,
              duration: exitDuration,
              easing: FLIGHT_EASING,
              fill: "forwards",
            }
          );
          anims.push(exitAnim);
        }
        scheduleTimer(finishStage, CURTAIN_END_MS - elapsed);
      }
    };

    if (isWait) {
      // Cold load still waiting for DOM/Newsreader 600: keep stage mounted and adopt once ready.
      const onReady = () => {
        if (detachWaitListeners) {
          detachWaitListeners();
          detachWaitListeners = null;
        }
        if (!adoptExistingFlight()) {
          startFallbackFlight();
        }
      };
      const onAbort = () => {
        if (detachWaitListeners) {
          detachWaitListeners();
          detachWaitListeners = null;
        }
        finishStage();
      };
      window.addEventListener(INTRO_READY_EVENT, onReady, { once: true });
      window.addEventListener(INTRO_ABORT_EVENT, onAbort, { once: true });
      detachWaitListeners = () => {
        window.removeEventListener(INTRO_READY_EVENT, onReady);
        window.removeEventListener(INTRO_ABORT_EVENT, onAbort);
      };
    } else if (!adoptExistingFlight()) {
      const f = typeof document.fonts !== "undefined" ? document.fonts : undefined;
      if (!f || typeof f.load !== "function") {
        startFallbackFlight();
      } else {
        void f.load('600 18px "Newsreader"', "Veritas").then(
          (faces) => {
            if (cancelled) return;
            if (faces && faces.length > 0) startFallbackFlight();
            else finishStage();
          },
          () => {
            if (!cancelled) finishStage();
          }
        );
      }
    }

    return () => {
      cancelled = true;
      timers.forEach((id) => window.clearTimeout(id));
      if (detachWaitListeners) {
        detachWaitListeners();
        detachWaitListeners = null;
      }
      if (adoptedFlight && window.__veritasIntroFlight) {
        const flight = window.__veritasIntroFlight;
        flight.timers.forEach((id) => window.clearTimeout(id));
        flight.anims.forEach((a) => {
          try {
            a.cancel();
          } catch {
            /* ignore */
          }
        });
        delete window.__veritasIntroFlight;
      }
      anims.forEach((a) => {
        try {
          a.cancel();
        } catch {
          /* ignore */
        }
      });
      stageEl.classList.remove("intro-stage--hydrated");
    };
  }, []);

  if (done) return null;

  return (
    <div ref={stageRef} className="intro-stage" aria-hidden="true" suppressHydrationWarning>
      <div ref={curtainRef} className="intro-curtain" />
      <div className="intro-wordmark-wrap">
        <span ref={wordmarkRef} className="intro-wordmark">
          <span className="intro-wordmark-glyph">Veritas</span>
        </span>
      </div>
    </div>
  );
}
