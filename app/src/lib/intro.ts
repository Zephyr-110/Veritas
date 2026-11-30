// Homepage first-load entrance ("restrained" intro).
//
// Contract:
// - The server HTML never carries a hidden initial state. The layout head script adds
//   `html.js`, and on "/" (when reduced motion is off) adds `html.intro` + `data-intro-t0`.
//   Without JS or `html.intro`, every element renders in its final, visible state.
// - CSS under `html.intro` drives the hero text; it is removed once those animations finish
//   or when navigating away from "/" so client-side navigations back never replay it.
// - Data rows (price panel, live market list) never wait for, nor are delayed by, the intro.
//   If they mount within INTRO_JOIN_MS of document start they join a short cascade once;
//   otherwise they appear immediately without animation. Only transform/opacity are animated
//   with fill `backwards`, so the resting layout is untouched.

export const JS_CLASS = "js";
export const INTRO_CLASS = "intro";
export const INTRO_T0_ATTR = "data-intro-t0";
/** Rows mounting later than this (ms after document head execution) appear without animation. */
export const INTRO_JOIN_MS = 2500;
export const ROW_RISE_PX = 10;
export const ROW_STAGGER_MS = 50;
export const ROW_DURATION_MS = 360;
/** Upper bound for a whole cascade: last row's delay + duration. */
export const ROW_CASCADE_MAX_MS = 800;
export const ROW_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

const MAX_DELAY_MS = ROW_CASCADE_MAX_MS - ROW_DURATION_MS;

type CascadeSlot = "prices" | "markets";
let consumed = false;
const playedSlots = new Set<CascadeSlot>();

/** Head-script snippet (kept here so the contract lives in one place). */
export const INTRO_HEAD_SCRIPT =
  `try{var d=document.documentElement;d.classList.add('${JS_CLASS}');` +
  `if(location.pathname==='/'&&!(window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches)){` +
  `d.classList.add('${INTRO_CLASS}');d.setAttribute('${INTRO_T0_ATTR}',String(Math.round(performance.now())))` +
  "}}catch(e){}";

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** True while late-mounting rows may still join the first-load cascade. */
export function introWindowOpen(nowMs: number = performance.now()): boolean {
  if (consumed || typeof document === "undefined") return false;
  const raw = document.documentElement.getAttribute(INTRO_T0_ATTR);
  if (raw == null) return false;
  const t0 = Number(raw);
  if (!Number.isFinite(t0)) return false;
  if (prefersReducedMotion()) return false;
  return nowMs - t0 <= INTRO_JOIN_MS;
}

export function cascadeDelay(index: number): number {
  return Math.min(Math.max(0, index) * ROW_STAGGER_MS, MAX_DELAY_MS);
}

/**
 * Fade + rise the given rows in sequence, at most once per slot, only if the first-load
 * window is still open. Call from a layout effect right after rows mount so the first painted
 * frame holds the start keyframe (no flash). Rows outside the viewport are left static.
 */
export function playIntroCascade(
  slot: CascadeSlot,
  rows: ArrayLike<Element>
): number {
  if (playedSlots.has(slot) || !rows.length || !introWindowOpen()) return 0;
  playedSlots.add(slot);
  const viewportBottom = window.innerHeight || document.documentElement.clientHeight;
  let index = 0;
  for (const row of Array.from(rows)) {
    if (typeof (row as HTMLElement).animate !== "function") continue;
    const rect = row.getBoundingClientRect();
    if (viewportBottom > 0 && (rect.top >= viewportBottom || rect.bottom <= 0)) continue;
    (row as HTMLElement).animate(
      [
        { opacity: 0, transform: `translateY(${ROW_RISE_PX}px)` },
        { opacity: 1, transform: "none" },
      ],
      {
        duration: ROW_DURATION_MS,
        delay: cascadeDelay(index),
        easing: ROW_EASING,
        fill: "backwards",
      }
    );
    index += 1;
  }
  return index;
}

/**
 * Drop `html.intro` once the hero's CSS entrance has run, so remounts render statically.
 */
export function releaseIntroWhenDone(scope: Element | null): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root.classList.contains(INTRO_CLASS)) return;
  const release = () => root.classList.remove(INTRO_CLASS);
  const anims =
    scope && typeof scope.getAnimations === "function"
      ? scope
          .getAnimations({ subtree: true })
          .filter((a) => String((a as CSSAnimation).animationName ?? "").startsWith("intro-"))
      : [];
  if (!anims.length) {
    release();
    return;
  }
  void Promise.allSettled(anims.map((a) => a.finished)).then(release);
}

/** Mark the first-load intro finished permanently for this session (e.g. on route leave). */
export function consumeIntro(): void {
  consumed = true;
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.remove(INTRO_CLASS);
  root.removeAttribute(INTRO_T0_ATTR);
}

export function resetIntroForTests(): void {
  consumed = false;
  playedSlots.clear();
}
