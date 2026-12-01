// Homepage entrance choreography (Stage-ready T0: zero cold-start penalty + Round 4 unified beat).
//
// Contract:
// - Server HTML never carries a hidden initial state. The layout head script adds
//   `html.js`, and on "/" (when reduced motion is off) enters Phase 1 (`html.intro` +
//   `html.intro-wait`) with a 4000ms navigation stall watchdog (`WAIT_SAFETY_MS`).
// - During `html.intro-wait`, the opaque black/light curtain holds the viewport with zero
//   FOUC and the wordmark stays hidden (`opacity: 0`) while waiting ONLY for DOM layout
//   and Newsreader 600 font readiness (never waiting for API/RPC data).
// - Phase 2 starts at `t_ready` (Stage Ready = 0ms): atomically swaps `intro-wait` ->
//   `intro-full`, writes `data-intro-t0 = t_ready`, schedules the compositor-thread
//   1100ms FLIP flight (1000–2100ms + 2100–2200ms handoff), arms the 2400ms stage-relative
//   safety cap (`FULL_SAFETY_MS`), and dispatches `veritas:intro-ready`.
// - Warm cache: font & DOM resolve in ~1 frame -> identical absolute timings to Round 4.
// - Cold start / Slow 4G: choreography starts fresh at `t_ready` -> zero late-penalty skip.
// - Extreme failure (font blocked or stalled): aborts immediately on font error or clears
//   at <= 4000ms from navigation so the page is always statically visible and usable.
// - Lite tier (`html.intro-lite`, SPA return to "/"): untouched from Round 2–4 (<= 1000ms).

export const JS_CLASS = "js";
export const INTRO_CLASS = "intro";
export const INTRO_WAIT_CLASS = "intro-wait";
export const INTRO_FULL_CLASS = "intro-full";
export const INTRO_LITE_CLASS = "intro-lite";
export const INTRO_T0_ATTR = "data-intro-t0";

export const INTRO_READY_EVENT = "veritas:intro-ready";
export const INTRO_ABORT_EVENT = "veritas:intro-abort";

/** Full tier: rows mounting later than this (ms after stage-ready t0) appear statically. */
export const INTRO_JOIN_MS = 2500;
/** Lite tier: rows mounting later than this (ms after return arming) appear statically. */
export const LITE_JOIN_MS = 900;

/** Hard ceiling while waiting for DOM + font readiness before self-clearing (ms from navigation). */
export const WAIT_SAFETY_MS = 4000;
/** Hard safety cap once the full stage starts playing (ms from stage-ready t0). */
export const FULL_SAFETY_MS = 2400;
export const LITE_SAFETY_MS = 1000;

export const ROW_RISE_PX = 10;
export const ROW_STAGGER_MS = 45;
export const ROW_DURATION_MS = 300;
/** Upper bound for a single row cascade: last row's slot delay + duration. */
export const ROW_CASCADE_MAX_MS = 800;
export const ROW_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

const MAX_DELAY_MS = ROW_CASCADE_MAX_MS - ROW_DURATION_MS;

export const FULL_CASCADE_SPEC = {
  prices: { floorMs: 1870, capMs: 120 },
  markets: { floorMs: 1890, capMs: 100 },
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

export interface IntroFlightHandle {
  anims: Animation[];
  timers: number[];
  done: boolean;
  doneAt: number;
}

export interface FlightSchedule {
  flightDelay: number;
  flightDuration: number;
  handoffDelay: number;
  handoffDuration: number;
  doneAt: number;
}

declare global {
  interface Window {
    __veritasIntroFlight?: IntroFlightHandle;
    __veritasIntroTimer?: number;
  }
}

let hasNavigated = false;
let consumed = false;
let liteT0: number | null = null;
const playedSlots = new Set<CascadeSlot>();
const activeRowAnimations = new Set<Animation>();
let activeReleaseCleanup: (() => void) | null = null;

// Queued cascades for rows that hydrate/mount during `html.intro-wait` (before font/stage ready).
const pendingWaitCascades = new Map<CascadeSlot, Element[]>();
let pendingWaitDetach: (() => void) | null = null;

/**
 * Pure schedule calculator relative to stage-ready t0 (NOT navigation start).
 * Because elapsed is measured from stage-ready t0, a cold start that becomes ready late
 * enters at elapsed ≈ 0 and plays every beat in full without late-penalty cancellation.
 */
export function computeFlightSchedule(elapsedSinceReadyMs: number): FlightSchedule {
  const el = Math.max(0, elapsedSinceReadyMs);
  const flightDelay = Math.max(0, 1000 - el);
  const flightDuration = el <= 1000 ? 1100 : Math.max(180, 2100 - el);
  const handoffDelay = Math.max(flightDelay + flightDuration, 2100 - el);
  return {
    flightDelay,
    flightDuration,
    handoffDelay,
    handoffDuration: 100,
    doneAt: 2200,
  };
}

/**
 * Pure safety-timeout calculator for an active stage (full or lite) relative to its
 * own start timestamp (`t_ready` for full, `liteT0` for lite).
 */
export function computeStageSafetyMs(elapsedSinceStartMs: number, capMs: number): number {
  if (elapsedSinceStartMs >= 0 && elapsedSinceStartMs < capMs) {
    return Math.max(50, Math.ceil(capMs - elapsedSinceStartMs));
  }
  return capMs;
}

/**
 * Head-script snippet kept as a single plain string literal (no template-literal `+`
 * concatenation) to avoid Next.js / SWC constant-folding corruption in production builds.
 *
 * Phase 1 (`html.intro-wait`): holds black/light curtain at frame 0 with wordmark hidden
 * (`opacity: 0`) and arms a 4000ms navigation stall watchdog (`WAIT_SAFETY_MS`).
 * Phase 2 (`html.intro-full`): fires only once DOM layout AND Newsreader 600 are ready;
 * swaps `intro-wait` -> `intro-full`, sets `data-intro-t0 = t_ready`, schedules the
 * 1000–2100ms compositor FLIP flight + 2100–2200ms handoff at exact `delay: 1000`, arms
 * the 2400ms stage-relative cap, and dispatches `veritas:intro-ready`.
 */
export const INTRO_HEAD_SCRIPT =
  "try{var d=document.documentElement;d.classList.add('js');if(location.pathname==='/'&&!(window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches)){d.classList.add('intro','intro-wait');var aborted=false;var started=false;var abort=function(){if(aborted)return;aborted=true;if(window.__veritasIntroTimer!==undefined){clearTimeout(window.__veritasIntroTimer);delete window.__veritasIntroTimer}d.classList.remove('intro','intro-wait','intro-full');d.removeAttribute('data-intro-t0');var s=document.querySelector('.intro-stage');if(s)s.style.display='none';try{window.dispatchEvent(new Event('veritas:intro-abort'))}catch(e){}};window.__veritasIntroTimer=setTimeout(function(){if(d.classList.contains('intro-wait')||d.classList.contains('intro-full'))abort()},4000);var startStage=function(retry){if(aborted||started||!d.classList.contains('intro-wait'))return;var st=document.querySelector('.intro-stage');var wm=document.querySelector('.intro-wordmark');if(!st||!wm||!wm.isConnected){abort();return}var sr=wm.getBoundingClientRect();if(sr.width===0){if(retry<3){requestAnimationFrame(function(){startStage(retry+1)});return}abort();return}var tg=document.querySelector('.header-brand .brand-word');var tr=tg?tg.getBoundingClientRect():null;started=true;if(window.__veritasIntroTimer!==undefined){clearTimeout(window.__veritasIntroTimer);delete window.__veritasIntroTimer}var tReady=Math.round(performance.now());d.setAttribute('data-intro-t0',String(tReady));d.classList.remove('intro-wait');d.classList.add('intro-full');st.setAttribute('data-intro-flight','1');window.__veritasIntroTimer=setTimeout(function(){if(d.classList.contains('intro-full')){d.classList.remove('intro','intro-full');d.removeAttribute('data-intro-t0');if(st.isConnected)st.style.display='none'}},2400);if(typeof wm.animate==='function'){var h={anims:[],timers:[],done:false,doneAt:2200};window.__veritasIntroFlight=h;var hide=function(){h.done=true;if(st.isConnected)st.style.display='none'};if(tr&&tr.width>0&&tr.height>0){var sc=tr.width/sr.width;var dx=(tr.left+tr.width/2)-(sr.left+sr.width/2);var dy=(tr.top+tr.height/2)-(sr.top+sr.height/2);var end='translate3d('+dx.toFixed(2)+'px,'+dy.toFixed(2)+'px,0) scale('+sc.toFixed(4)+')';var a1=wm.animate([{transform:'translate3d(0,0,0) scale(1)'},{transform:end}],{delay:1000,duration:1100,easing:'cubic-bezier(0.22,1,0.36,1)',fill:'forwards'});var a2=wm.animate([{opacity:1},{opacity:0}],{delay:2100,duration:100,easing:'cubic-bezier(0,0,1,1)',fill:'forwards'});h.anims.push(a1,a2);a2.finished.then(hide,function(){});h.timers.push(setTimeout(hide,2240))}else{h.doneAt=1850;h.anims.push(wm.animate([{opacity:1,transform:'translate3d(0,0,0) scale(1)'},{opacity:0,transform:'translate3d(0,-18px,0) scale(0.92)'}],{delay:1000,duration:600,easing:'cubic-bezier(0.22,1,0.36,1)',fill:'forwards'}));h.timers.push(setTimeout(hide,1850))}}try{window.dispatchEvent(new Event('veritas:intro-ready'))}catch(e){}};var boot=function(){if(aborted||started||!d.classList.contains('intro-wait'))return;var st=document.querySelector('.intro-stage');var wm=document.querySelector('.intro-wordmark');if(!st||!wm)return;var f=document.fonts;if(!f||typeof f.load!=='function'){startStage(0)}else{f.load('600 18px \"Newsreader\"','Veritas').then(function(faces){if(aborted||started)return;if(faces&&faces.length>0){startStage(0)}else{abort()}},function(){abort()})}};if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',boot,{once:true})}else{boot()}}}catch(e){}";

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

function clearPendingWaitCascades(): void {
  pendingWaitCascades.clear();
  if (pendingWaitDetach) {
    pendingWaitDetach();
    pendingWaitDetach = null;
  }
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
  root.classList.remove(INTRO_CLASS, INTRO_WAIT_CLASS, INTRO_FULL_CLASS, INTRO_LITE_CLASS);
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
  if (
    typeof document !== "undefined" &&
    !consumed &&
    !prefersReducedMotion() &&
    document.documentElement.classList.contains(INTRO_WAIT_CLASS)
  ) {
    return true;
  }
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
  if (
    root.classList.contains(INTRO_WAIT_CLASS) ||
    root.classList.contains(INTRO_FULL_CLASS) ||
    root.classList.contains(INTRO_LITE_CLASS)
  ) {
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
 * full or lite intro window is open. If called during `html.intro-wait` (before font/stage
 * ready on a cold load), queues the slot and plays it immediately on `veritas:intro-ready`.
 * Batches all geometry reads before WAAPI writes to avoid layout thrashing.
 */
export function playIntroCascade(
  slot: CascadeSlot,
  rows: ArrayLike<Element>
): number {
  if (playedSlots.has(slot) || !rows.length || typeof document === "undefined") return 0;

  const root = document.documentElement;
  if (!consumed && !prefersReducedMotion() && root.classList.contains(INTRO_WAIT_CLASS)) {
    pendingWaitCascades.set(slot, Array.from(rows));
    if (!pendingWaitDetach && typeof window !== "undefined") {
      const flush = () => {
        const queued = Array.from(pendingWaitCascades.entries());
        clearPendingWaitCascades();
        for (const [queuedSlot, queuedRows] of queued) {
          const connected = queuedRows.filter((el) => el.isConnected);
          if (connected.length) {
            playIntroCascade(queuedSlot, connected);
          }
        }
      };
      const onAbort = () => {
        clearPendingWaitCascades();
      };
      window.addEventListener(INTRO_READY_EVENT, flush, { once: true });
      window.addEventListener(INTRO_ABORT_EVENT, onAbort, { once: true });
      pendingWaitDetach = () => {
        window.removeEventListener(INTRO_READY_EVENT, flush);
        window.removeEventListener(INTRO_ABORT_EVENT, onAbort);
      };
    }
    return 0;
  }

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
 * Drop `html.intro` / `html.intro-wait` / `html.intro-full` / `html.intro-lite` and
 * `data-intro-t0` once all `intro-*` CSS animations on `scope` and `header.app-header`
 * finish, bounded by a hard stage-relative safety timeout (2400ms full / 1000ms lite).
 * If invoked while still in `html.intro-wait` (cold load waiting for font/layout),
 * waits for `veritas:intro-ready` before watching CSS animations so it never clears early.
 */
export function releaseIntroWhenDone(scope: Element | null): () => void {
  if (typeof document === "undefined") return () => {};
  const root = document.documentElement;
  const isWait = root.classList.contains(INTRO_WAIT_CLASS);
  const isFull = root.classList.contains(INTRO_FULL_CLASS);
  const isLite = root.classList.contains(INTRO_LITE_CLASS);
  if (!root.classList.contains(INTRO_CLASS) && !isWait && !isFull && !isLite) {
    return () => {};
  }

  if (activeReleaseCleanup) {
    activeReleaseCleanup();
    activeReleaseCleanup = null;
  }

  let finished = false;
  let timerId: number | null = null;
  let detachWaitListeners: (() => void) | null = null;

  const cleanup = () => {
    finished = true;
    if (timerId !== null) {
      window.clearTimeout(timerId);
      timerId = null;
    }
    if (detachWaitListeners) {
      detachWaitListeners();
      detachWaitListeners = null;
    }
    if (activeReleaseCleanup === cleanup) {
      activeReleaseCleanup = null;
    }
  };

  const release = () => {
    if (finished) return;
    const wasLite = root.classList.contains(INTRO_LITE_CLASS);
    cleanup();
    clearIntroClasses();
    if (wasLite) {
      liteT0 = null;
    }
  };

  const watchActiveAnimations = () => {
    if (finished) return;
    const activeIsFull = root.classList.contains(INTRO_FULL_CLASS);
    const activeIsLite = root.classList.contains(INTRO_LITE_CLASS);
    if (!root.classList.contains(INTRO_CLASS) && !activeIsFull && !activeIsLite) {
      cleanup();
      return;
    }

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
      return;
    }

    const maxCap = activeIsLite ? LITE_SAFETY_MS : FULL_SAFETY_MS;
    let safetyMs = maxCap;
    if (activeIsLite && liteT0 !== null) {
      safetyMs = computeStageSafetyMs(performance.now() - liteT0, maxCap);
    } else if (activeIsFull) {
      const raw = root.getAttribute(INTRO_T0_ATTR);
      const t0 = raw != null ? Number(raw) : NaN;
      if (Number.isFinite(t0)) {
        safetyMs = computeStageSafetyMs(performance.now() - t0, maxCap);
      }
    }

    timerId = window.setTimeout(release, safetyMs);
    void Promise.allSettled(anims.map((a) => a.finished)).then(release);
  };

  activeReleaseCleanup = cleanup;

  if (isWait && typeof window !== "undefined") {
    const onReady = () => {
      if (detachWaitListeners) {
        detachWaitListeners();
        detachWaitListeners = null;
      }
      watchActiveAnimations();
    };
    const onAbort = () => {
      cleanup();
    };
    window.addEventListener(INTRO_READY_EVENT, onReady, { once: true });
    window.addEventListener(INTRO_ABORT_EVENT, onAbort, { once: true });
    detachWaitListeners = () => {
      window.removeEventListener(INTRO_READY_EVENT, onReady);
      window.removeEventListener(INTRO_ABORT_EVENT, onAbort);
    };
    return cleanup;
  }

  watchActiveAnimations();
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
  clearPendingWaitCascades();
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
  clearPendingWaitCascades();
  if (activeReleaseCleanup) {
    activeReleaseCleanup();
    activeReleaseCleanup = null;
  }
  clearHeadIntroHandles();
  cancelActiveRowAnimations();
}
