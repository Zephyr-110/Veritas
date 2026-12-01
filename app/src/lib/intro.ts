// Homepage entrance choreography (Round 2: full micro-sink + lite slowed cascade).
//
// Contract:
// - Server HTML never carries a hidden initial state. The layout head script adds
//   `html.js`, and on "/" (when reduced motion is off) adds `html.intro` + `html.intro-full`
//   + `data-intro-t0`. Without JS or `html.intro`, every element renders statically.
// - Full tier (`html.intro-full`, hard load on "/"):
//   - 0–250ms: black curtain + centered Newsreader 600 "Veritas" fade-in (opacity 0→1, ease-out)
//   - 0–900ms: page hydrates and data mounts quietly behind the curtain
//   - 900–1050ms: 150ms quiet beat (wordmark completely still)
//   - 1050–1750ms: slow micro-sink (-14px→0, 700ms, cubic-bezier(0.16, 1, 0.3, 1), opacity 1)
//   - 1450–1900ms: layered tail overlap — curtain dissolves (450ms), hero title rises (450ms,
//     60ms stagger), price panel & live markets fade in (400ms); wordmark dissolves 1750–1900ms
//   - <= 2000ms: clean exit with zero residual transforms/classes
// - Lite tier (`html.intro-lite`, SPA return to "/"):
//   - No curtain, no wordmark beat, fixed header untouched.
//   - Slowed cascade (~1.3x durations, +20ms stagger gaps, unchanged easing), <= 1000ms.
// - Only transform (translate3d) and opacity animate, with fill `backwards` on resting
//   elements so post-animation layout and styles have zero residue.

export const JS_CLASS = "js";
export const INTRO_CLASS = "intro";
export const INTRO_FULL_CLASS = "intro-full";
export const INTRO_LITE_CLASS = "intro-lite";
export const INTRO_T0_ATTR = "data-intro-t0";

/** Full tier: rows mounting later than this (ms after head script) appear statically. */
export const INTRO_JOIN_MS = 2500;
/** Lite tier: rows mounting later than this (ms after return arming) appear statically. */
export const LITE_JOIN_MS = 900;

export const FULL_SAFETY_MS = 2000;
export const LITE_SAFETY_MS = 1000;

export const ROW_RISE_PX = 10;
export const ROW_STAGGER_MS = 45;
export const ROW_DURATION_MS = 300;
/** Upper bound for a single row cascade: last row's slot delay + duration. */
export const ROW_CASCADE_MAX_MS = 800;
export const ROW_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

const MAX_DELAY_MS = ROW_CASCADE_MAX_MS - ROW_DURATION_MS;

export const FULL_CASCADE_SPEC = {
  prices: { floorMs: 1540, capMs: 140 },
  markets: { floorMs: 1580, capMs: 100 },
  risePx: ROW_RISE_PX,
  staggerMs: ROW_STAGGER_MS,
  durationMs: ROW_DURATION_MS,
} as const;

export const LITE_CASCADE_SPEC = {
  prices: { floorMs: 240, capMs: 240 },
  markets: { floorMs: 410, capMs: 180 },
  risePx: 8,
  staggerMs: 60,
  durationMs: 390,
} as const;

type CascadeSlot = "prices" | "markets";
type IntroTier = "full" | "lite";

declare global {
  interface Window {
    __veritasIntroTimer?: number;
  }
}

let hasNavigated = false;
let consumed = false;
let liteT0: number | null = null;
const playedSlots = new Set<CascadeSlot>();
const activeRowAnimations = new Set<Animation>();
let activeReleaseCleanup: (() => void) | null = null;

/**
 * Head-script snippet kept as a single plain string literal (no template-literal `+`
 * concatenation) to avoid Next.js / SWC constant-folding corruption in production builds.
 * Arms `html.intro` + `html.intro-full` on "/" and sets a 2000ms hard safety cleanup
 * in case hydration is delayed. All curtain/wordmark motion runs on the CSS compositor.
 */
export const INTRO_HEAD_SCRIPT =
  "try{var d=document.documentElement;d.classList.add('js');if(location.pathname==='/'&&!(window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches)){d.classList.add('intro','intro-full');d.setAttribute('data-intro-t0',String(Math.round(performance.now())));window.__veritasIntroTimer=setTimeout(function(){if(d.classList.contains('intro-full')){d.classList.remove('intro','intro-full');d.removeAttribute('data-intro-t0');var s=document.querySelector('.intro-stage');if(s)s.style.display='none'}},2000)}}catch(e){}";

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function cancelActiveRowAnimations(): void {
  activeRowAnimations.forEach((anim) => {
    try {
      anim.cancel();
    } catch {
      /* ignore already-detached animations */
    }
  });
  activeRowAnimations.clear();
}

function clearHeadIntroTimer(): void {
  if (typeof window === "undefined") return;
  if (window.__veritasIntroTimer !== undefined) {
    window.clearTimeout(window.__veritasIntroTimer);
    delete window.__veritasIntroTimer;
  }
}

function clearIntroClasses(): void {
  if (typeof document === "undefined") return;
  clearHeadIntroTimer();
  const root = document.documentElement;
  root.classList.remove(INTRO_CLASS, INTRO_FULL_CLASS, INTRO_LITE_CLASS);
  root.removeAttribute(INTRO_T0_ATTR);
}

function resolveActiveWindow(
  nowMs: number
): { tier: IntroTier; t0: number; elapsed: number } | null {
  if (typeof document === "undefined" || prefersReducedMotion()) return null;
  const root = document.documentElement;

  if (liteT0 !== null && root.classList.contains(INTRO_LITE_CLASS)) {
    const elapsed = nowMs - liteT0;
    if (elapsed <= LITE_JOIN_MS) {
      return { tier: "lite", t0: liteT0, elapsed: Math.max(0, elapsed) };
    }
    return null;
  }

  if (consumed) return null;
  const raw = root.getAttribute(INTRO_T0_ATTR);
  if (raw == null) return null;
  const t0 = Number(raw);
  if (!Number.isFinite(t0)) return null;
  const elapsed = nowMs - t0;
  if (elapsed <= INTRO_JOIN_MS) {
    return { tier: "full", t0, elapsed: Math.max(0, elapsed) };
  }
  return null;
}

/** True while late-mounting rows may still join the active intro cascade window. */
export function introWindowOpen(nowMs: number = performance.now()): boolean {
  return resolveActiveWindow(nowMs) !== null;
}

export function cascadeDelay(index: number): number {
  return Math.min(Math.max(0, index) * ROW_STAGGER_MS, MAX_DELAY_MS);
}

/**
 * Arm the lite entrance tier when navigating back to "/" inside the SPA.
 * Must be called from a layout effect before child row cascades run.
 */
export function armReturnIntro(): boolean {
  if (typeof document === "undefined") return false;
  if (!hasNavigated || prefersReducedMotion()) return false;
  const root = document.documentElement;
  if (root.classList.contains(INTRO_FULL_CLASS) || root.classList.contains(INTRO_LITE_CLASS)) {
    return false;
  }
  cancelActiveRowAnimations();
  playedSlots.clear();
  liteT0 = performance.now();
  root.classList.add(INTRO_CLASS, INTRO_LITE_CLASS);
  return true;
}

/**
 * Fade + rise visible rows in sequence, at most once per slot, only while the active
 * full or lite intro window is open. Batches all geometry reads before WAAPI writes
 * to avoid layout thrashing. Rows outside the viewport are left static.
 */
export function playIntroCascade(
  slot: CascadeSlot,
  rows: ArrayLike<Element>
): number {
  if (playedSlots.has(slot) || !rows.length) return 0;
  const nowMs = performance.now();
  const win = resolveActiveWindow(nowMs);
  if (!win) return 0;

  playedSlots.add(slot);
  const spec = win.tier === "lite" ? LITE_CASCADE_SPEC : FULL_CASCADE_SPEC;
  const slotSpec = spec[slot];
  const baseDelay = Math.max(0, slotSpec.floorMs - win.elapsed);

  // Batch all layout reads before issuing any WAAPI writes.
  const viewportBottom = window.innerHeight || document.documentElement.clientHeight;
  const visibleRows: HTMLElement[] = [];
  for (const row of Array.from(rows)) {
    const el = row as HTMLElement;
    if (typeof el.animate !== "function") continue;
    const rect = el.getBoundingClientRect();
    if (viewportBottom > 0 && (rect.top >= viewportBottom || rect.bottom <= 0)) continue;
    visibleRows.push(el);
  }

  for (let i = 0; i < visibleRows.length; i += 1) {
    const delay = Math.round(baseDelay + Math.min(i * spec.staggerMs, slotSpec.capMs));
    const anim = visibleRows[i].animate(
      [
        { opacity: 0, transform: `translate3d(0, ${spec.risePx}px, 0)` },
        { opacity: 1, transform: "none" },
      ],
      {
        duration: spec.durationMs,
        delay,
        easing: ROW_EASING,
        fill: "backwards",
      }
    );
    if (anim) {
      activeRowAnimations.add(anim);
      void anim.finished?.then(
        () => activeRowAnimations.delete(anim),
        () => activeRowAnimations.delete(anim)
      );
    }
  }

  return visibleRows.length;
}

/**
 * Drop `html.intro` / `html.intro-full` / `html.intro-lite` and `data-intro-t0` once
 * all `intro-*` CSS animations on `scope` and `header.app-header` finish, bounded by
 * a hard safety timeout (2000ms full / 1000ms lite). Returns a cleanup callback.
 */
export function releaseIntroWhenDone(scope: Element | null): () => void {
  if (typeof document === "undefined") return () => {};
  const root = document.documentElement;
  const isFull = root.classList.contains(INTRO_FULL_CLASS);
  const isLite = root.classList.contains(INTRO_LITE_CLASS);
  if (!root.classList.contains(INTRO_CLASS) && !isFull && !isLite) {
    return () => {};
  }

  if (activeReleaseCleanup) {
    activeReleaseCleanup();
    activeReleaseCleanup = null;
  }

  let finished = false;
  let timerId: number | null = null;

  const cleanup = () => {
    finished = true;
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
    if (activeReleaseCleanup === cleanup) {
      activeReleaseCleanup = null;
    }
  };

  const release = () => {
    if (finished) return;
    cleanup();
    clearIntroClasses();
    if (isLite) {
      liteT0 = null;
    }
  };

  const anims: Animation[] = [];
  const collect = (el: Element | null) => {
    if (!el || typeof el.getAnimations !== "function") return;
    for (const anim of el.getAnimations({ subtree: true })) {
      if (String((anim as CSSAnimation).animationName ?? "").startsWith("intro-")) {
        anims.push(anim);
      }
    }
  };

  collect(scope);
  const header = document.querySelector("header.app-header");
  if (header && (!scope || !scope.contains(header))) {
    collect(header);
  }

  if (!anims.length) {
    release();
    return () => {};
  }

  const maxCap = isLite ? LITE_SAFETY_MS : FULL_SAFETY_MS;
  let safetyMs = maxCap;
  if (isLite && liteT0 !== null) {
    const elapsed = performance.now() - liteT0;
    if (elapsed >= 0 && elapsed < maxCap) {
      safetyMs = Math.max(50, Math.ceil(maxCap - elapsed));
    }
  } else if (isFull) {
    const raw = root.getAttribute(INTRO_T0_ATTR);
    const t0 = raw != null ? Number(raw) : NaN;
    if (Number.isFinite(t0)) {
      const elapsed = performance.now() - t0;
      if (elapsed >= 0 && elapsed < maxCap) {
        safetyMs = Math.max(50, Math.ceil(maxCap - elapsed));
      }
    }
  }

  activeReleaseCleanup = cleanup;
  timerId = window.setTimeout(release, safetyMs);
  void Promise.allSettled(anims.map((a) => a.finished)).then(release);

  return cleanup;
}

/**
 * End any active intro immediately on route leave or non-home landing, and mark
 * that the session has visited another route so future returns to "/" play lite tier.
 */
export function consumeIntro(): void {
  hasNavigated = true;
  consumed = true;
  liteT0 = null;
  playedSlots.clear();
  if (activeReleaseCleanup) {
    activeReleaseCleanup();
    activeReleaseCleanup = null;
  }
  cancelActiveRowAnimations();
  clearIntroClasses();
}

export function resetIntroForTests(): void {
  hasNavigated = false;
  consumed = false;
  liteT0 = null;
  playedSlots.clear();
  if (activeReleaseCleanup) {
    activeReleaseCleanup();
    activeReleaseCleanup = null;
  }
  clearHeadIntroTimer();
  cancelActiveRowAnimations();
}
