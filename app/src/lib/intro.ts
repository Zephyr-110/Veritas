// Homepage entrance choreography (Round 3: slow FLIP flight into fixed header + slowed lite return).
//
// Contract:
// - Server HTML never carries a hidden initial state. The layout head script adds
//   `html.js`, and on "/" (when reduced motion is off) adds `html.intro` + `html.intro-full`
//   + `data-intro-t0`. Without JS or `html.intro`, every element renders statically.
// - Full tier (`html.intro-full`, hard load on "/"):
//   - 0–250ms: black curtain + centered Newsreader 600 "Veritas" fade-in (opacity 0→1, ease-out)
//   - 0–850ms: page hydrates and data mounts quietly behind the curtain
//   - 850–1000ms: 150ms quiet beat (wordmark completely still)
//   - 1000–1850ms: slow FLIP flight into `.header-brand .brand-word` (850ms,
//     cubic-bezier(0.22, 1, 0.36, 1), opacity 1 throughout; seamless handoff 1790–1950ms)
//   - 1500–1990ms: overlapping tail — curtain dissolves (450ms), hero title lines rise
//     (450ms, 60ms stagger), price panel & live markets fade in (400ms)
//   - <= 2000ms: clean exit with zero residual transforms/classes (hard cap 2000ms)
// - Lite tier (`html.intro-lite`, SPA return to "/"):
//   - Unchanged from Round 2: no curtain, no wordmark beat, fixed header untouched,
//     slowed cascade (~1.3x durations, +20ms stagger gaps), <= 1000ms.
// - Only transform (translate3d / scale) and opacity animate, with fill `backwards` on
//   resting elements so post-animation layout and styles have zero residue.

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
  prices: { floorMs: 1610, capMs: 80 },
  markets: { floorMs: 1630, capMs: 60 },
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

let hasNavigated = false;
let consumed = false;
let liteT0: number | null = null;
const playedSlots = new Set<CascadeSlot>();
const activeRowAnimations = new Set<Animation>();
let activeReleaseCleanup: (() => void) | null = null;

export interface IntroFlightHandle {
  anims: Animation[];
  timers: number[];
  done: boolean;
  doneAt: number;
}

declare global {
  interface Window {
    __veritasIntroFlight?: IntroFlightHandle;
    __veritasIntroTimer?: number;
  }
}

/**
 * Head-script snippet kept as a single plain string literal (no template-literal `+`
 * concatenation) to avoid Next.js / SWC constant-folding corruption in production builds.
 * Arms `html.intro` + `html.intro-full` on "/" and schedules the compositor-thread
 * wordmark FLIP flight on DOMContentLoaded (1000–1850ms flight + 1850–1950ms handoff)
 * so takeoff never waits for React bundle hydration.
 */
export const INTRO_HEAD_SCRIPT =
  "try{var d=document.documentElement;d.classList.add('js');if(location.pathname==='/'&&!(window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches)){d.classList.add('intro','intro-full');var t0=Math.round(performance.now());d.setAttribute('data-intro-t0',String(t0));window.__veritasIntroTimer=setTimeout(function(){if(d.classList.contains('intro-full')){d.classList.remove('intro','intro-full');d.removeAttribute('data-intro-t0');var s=document.querySelector('.intro-stage');if(s)s.style.display='none'}},2000);var launched=false;var boot=function(){if(launched||!d.classList.contains('intro-full'))return;var st=document.querySelector('.intro-stage');var wm=document.querySelector('.intro-wordmark');if(!st||!wm||st.classList.contains('intro-stage--hydrated'))return;launched=true;var cu=document.querySelector('.intro-curtain');var launch=function(retried){if(!d.classList.contains('intro-full')||!wm.isConnected||st.classList.contains('intro-stage--hydrated'))return;var sr=wm.getBoundingClientRect();if(sr.width===0&&!retried){requestAnimationFrame(function(){launch(true)});return}var tg=document.querySelector('.header-brand .brand-word');var tr=tg?tg.getBoundingClientRect():null;var ca=cu&&cu.getAnimations?cu.getAnimations()[0]:null;var ct=ca&&ca.currentTime!=null?(typeof ca.currentTime==='number'?ca.currentTime:Number(ca.currentTime.value)):NaN;var el=isFinite(ct)&&ct>=0?ct:Math.max(0,performance.now()-t0);st.setAttribute('data-intro-flight','1');if(typeof wm.animate!=='function')return;var h={anims:[],timers:[],done:false,doneAt:1950};window.__veritasIntroFlight=h;var hide=function(){h.done=true;if(st.isConnected)st.style.display='none'};if(tr&&tr.width>0&&tr.height>0&&sr.width>0){if(el>=1850){hide();return}var sc=tr.width/sr.width;var dx=(tr.left+tr.width/2)-(sr.left+sr.width/2);var dy=(tr.top+tr.height/2)-(sr.top+sr.height/2);var end='translate3d('+dx.toFixed(2)+'px,'+dy.toFixed(2)+'px,0) scale('+sc.toFixed(4)+')';var fd=Math.max(0,1000-el);var fdur=el<=1000?850:Math.max(180,1850-el);var od=Math.max(fd+fdur,1850-el);var a1=wm.animate([{transform:'translate3d(0,0,0) scale(1)'},{transform:end}],{delay:fd,duration:fdur,easing:'cubic-bezier(0.22,1,0.36,1)',fill:'forwards'});var a2=wm.animate([{opacity:1},{opacity:0}],{delay:od,duration:100,easing:'cubic-bezier(0,0,1,1)',fill:'forwards'});h.anims.push(a1,a2);a2.finished.then(hide,function(){});h.timers.push(setTimeout(hide,Math.max(od+140,1950-el+40)))}else{h.doneAt=1950;if(el>=1950){hide();return}if(el<1550){var md=Math.max(0,1000-el);var mdur=el<=1000?550:Math.max(150,1550-el);h.anims.push(wm.animate([{opacity:1,transform:'translate3d(0,0,0) scale(1)'},{opacity:0,transform:'translate3d(0,-18px,0) scale(0.92)'}],{delay:md,duration:mdur,easing:'cubic-bezier(0.22,1,0.36,1)',fill:'forwards'}))}h.timers.push(setTimeout(hide,Math.max(0,1950-el)))}};var f=document.fonts;var el0=Math.max(0,performance.now()-t0);if(!f||!f.check||f.check('600 18px \"Newsreader\"')||el0>=900){launch(false)}else{st.setAttribute('data-intro-flight','1');var go=false;var once=function(){if(!go){go=true;launch(false)}};setTimeout(once,Math.max(0,920-el0));f.load('600 18px \"Newsreader\"').then(once,once)}};if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',boot,{once:true})}else{boot()}}}catch(e){}";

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

function clearHeadIntroHandles(): void {
  if (typeof window === "undefined") return;
  if (window.__veritasIntroTimer !== undefined) {
    window.clearTimeout(window.__veritasIntroTimer);
    delete window.__veritasIntroTimer;
  }
  const flight = window.__veritasIntroFlight;
  if (flight) {
    flight.timers.forEach((id) => window.clearTimeout(id));
    flight.anims.forEach((anim) => {
      try {
        anim.cancel();
      } catch {
        /* ignore */
      }
    });
    delete window.__veritasIntroFlight;
  }
}

function clearIntroClasses(): void {
  if (typeof document === "undefined") return;
  if (typeof window !== "undefined" && window.__veritasIntroTimer !== undefined) {
    window.clearTimeout(window.__veritasIntroTimer);
    delete window.__veritasIntroTimer;
  }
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
  clearHeadIntroHandles();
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
  clearHeadIntroHandles();
  cancelActiveRowAnimations();
}
