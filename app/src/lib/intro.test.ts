import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  FULL_CASCADE_SPEC,
  FULL_SAFETY_MS,
  INTRO_CLASS,
  INTRO_FULL_CLASS,
  INTRO_HEAD_SCRIPT,
  INTRO_JOIN_MS,
  INTRO_LITE_CLASS,
  INTRO_T0_ATTR,
  JS_CLASS,
  LITE_CASCADE_SPEC,
  LITE_JOIN_MS,
  LITE_SAFETY_MS,
  ROW_CASCADE_MAX_MS,
  ROW_DURATION_MS,
  ROW_RISE_PX,
  ROW_STAGGER_MS,
  armReturnIntro,
  cascadeDelay,
  consumeIntro,
  introWindowOpen,
  playIntroCascade,
  releaseIntroWhenDone,
  resetIntroForTests,
} from "@/lib/intro";

function mockMatchMedia(reduced: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? reduced : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function makeRows(count: number, top = 120): HTMLElement[] {
  return Array.from({ length: count }, (_, i) => {
    const el = document.createElement("div");
    el.getBoundingClientRect = () =>
      ({
        top: top + i * 48,
        bottom: top + i * 48 + 44,
        left: 0,
        right: 400,
        width: 400,
        height: 44,
        x: 0,
        y: top + i * 48,
        toJSON: () => ({}),
      }) as DOMRect;
    el.animate = vi.fn().mockReturnValue({
      finished: Promise.resolve(),
      cancel: vi.fn(),
    });
    return el;
  });
}

beforeEach(() => {
  resetIntroForTests();
  document.documentElement.className = "";
  document.documentElement.removeAttribute(INTRO_T0_ATTR);
  document.body.innerHTML = "";
  window.history.replaceState(null, "", "/");
  Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
  mockMatchMedia(false);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("intro choreography contract (Round 3 slow FLIP + slowed lite)", () => {
  it("head script parses cleanly and adds js + intro + intro-full on / only when reduced motion is off", () => {
    expect(INTRO_HEAD_SCRIPT).toContain("d.classList.add('js')");
    expect(INTRO_HEAD_SCRIPT).toContain("d.classList.add('intro','intro-full')");

    const runHead = new Function(INTRO_HEAD_SCRIPT);
    runHead();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).not.toBeNull();

    document.documentElement.className = "";
    document.documentElement.removeAttribute(INTRO_T0_ATTR);
    mockMatchMedia(true);
    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
  });

  it("head script does not arm intro when landing on a non-home route", () => {
    window.history.replaceState(null, "", "/markets");
    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
  });

  it("head script schedules 2000ms hard safety cleanup when hydration is delayed", () => {
    vi.useFakeTimers();
    const stage = document.createElement("div");
    stage.className = "intro-stage";
    document.body.appendChild(stage);

    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(true);

    vi.advanceTimersByTime(1999);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(true);

    vi.advanceTimersByTime(1);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
    expect(stage.style.display).toBe("none");
  });

  it("head script schedules pre-hydration slow FLIP flight (1000–1850ms) and handoff (1850–1950ms) on SSR DOM", () => {
    vi.spyOn(performance, "now").mockReturnValue(20);
    const stage = document.createElement("div");
    stage.className = "intro-stage";
    const curtain = document.createElement("div");
    curtain.className = "intro-curtain";
    const wm = document.createElement("span");
    wm.className = "intro-wordmark";
    wm.getBoundingClientRect = () =>
      ({
        left: 548.89,
        top: 366,
        width: 332.22,
        height: 168,
        right: 881.11,
        bottom: 534,
        x: 548.89,
        y: 366,
        toJSON: () => ({}),
      }) as DOMRect;
    const animateCalls: Array<{ keyframes: Keyframe[]; options: KeyframeAnimationOptions }> = [];
    wm.animate = vi.fn((keyframes: Keyframe[], options?: number | KeyframeAnimationOptions) => {
      animateCalls.push({
        keyframes,
        options: (typeof options === "object" ? options : {}) as KeyframeAnimationOptions,
      });
      return { finished: Promise.resolve(), cancel: vi.fn() } as unknown as Animation;
    }) as unknown as typeof wm.animate;
    stage.appendChild(curtain);
    stage.appendChild(wm);

    const header = document.createElement("header");
    header.className = "app-header";
    const brand = document.createElement("a");
    brand.className = "header-brand";
    const bw = document.createElement("span");
    bw.className = "brand-word";
    bw.getBoundingClientRect = () =>
      ({
        left: 127,
        top: 14,
        width: 55.38,
        height: 28,
        right: 182.38,
        bottom: 42,
        x: 127,
        y: 14,
        toJSON: () => ({}),
      }) as DOMRect;
    brand.appendChild(bw);
    header.appendChild(brand);
    document.body.appendChild(header);
    document.body.appendChild(stage);

    new Function(INTRO_HEAD_SCRIPT)();

    expect(stage.getAttribute("data-intro-flight")).toBe("1");
    expect(animateCalls).toHaveLength(2);
    // 1440x900: dx = -560.31px, dy = -422.00px, scale = 0.1667; 1000ms delay, 850ms flight
    expect(animateCalls[0].keyframes).toEqual([
      { transform: "translate3d(0,0,0) scale(1)" },
      { transform: "translate3d(-560.31px,-422.00px,0) scale(0.1667)" },
    ]);
    expect(animateCalls[0].options).toMatchObject({
      delay: 1000,
      duration: 850,
      easing: "cubic-bezier(0.22,1,0.36,1)",
      fill: "forwards",
    });
    // Opacity remains 1 throughout 1000–1850ms, then fades 1->0 across 1850–1950ms
    expect(animateCalls[1].keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);
    expect(animateCalls[1].options).toMatchObject({
      delay: 1850,
      duration: 100,
      easing: "cubic-bezier(0,0,1,1)",
      fill: "forwards",
    });
    expect(window.__veritasIntroFlight).toBeDefined();
    expect(window.__veritasIntroFlight?.doneAt).toBe(1950);
  });

  it("caps cascade timing so total full <= 2000ms, lite <= 1000ms, and single cascade <= 800ms", () => {
    expect(ROW_RISE_PX).toBeGreaterThanOrEqual(8);
    expect(ROW_RISE_PX).toBeLessThanOrEqual(12);
    expect(ROW_STAGGER_MS).toBeGreaterThanOrEqual(40);
    expect(ROW_STAGGER_MS).toBeLessThanOrEqual(60);
    for (let i = 0; i < 30; i += 1) {
      expect(cascadeDelay(i) + ROW_DURATION_MS).toBeLessThanOrEqual(ROW_CASCADE_MAX_MS);
    }

    expect(
      FULL_CASCADE_SPEC.prices.floorMs + FULL_CASCADE_SPEC.prices.capMs + FULL_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(FULL_SAFETY_MS);
    expect(
      FULL_CASCADE_SPEC.markets.floorMs + FULL_CASCADE_SPEC.markets.capMs + FULL_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(FULL_SAFETY_MS);

    expect(
      LITE_CASCADE_SPEC.prices.floorMs + LITE_CASCADE_SPEC.prices.capMs + LITE_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(LITE_SAFETY_MS);
    expect(
      LITE_CASCADE_SPEC.markets.floorMs + LITE_CASCADE_SPEC.markets.capMs + LITE_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(LITE_SAFETY_MS);
  });

  it("applies full-tier tail floor delays (1610/1630ms), starts immediately after floor, and skips late arrivals", () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "100");
    // Early arrival during 0–850ms quiet assembly (elapsed = 400ms < 1610ms -> baseDelay = 1210ms)
    vi.spyOn(performance, "now").mockReturnValue(500);

    const priceRows = makeRows(6);
    expect(playIntroCascade("prices", priceRows)).toBe(6);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual([
      { opacity: 0, transform: `translate3d(0, ${ROW_RISE_PX}px, 0)` },
      { opacity: 1, transform: "none" },
    ]);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: FULL_CASCADE_SPEC.durationMs,
      delay: 1210,
      fill: "backwards",
    });
    expect((priceRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: FULL_CASCADE_SPEC.durationMs,
      delay: 1210 + FULL_CASCADE_SPEC.prices.capMs,
      fill: "backwards",
    });

    // Second call for same slot must not replay
    expect(playIntroCascade("prices", makeRows(6))).toBe(0);

    // Markets arriving after 1630ms floor (elapsed = 1750ms <= 2500ms) start with 0ms baseDelay
    vi.spyOn(performance, "now").mockReturnValue(1850);
    const marketRows = makeRows(7);
    expect(playIntroCascade("markets", marketRows)).toBe(7);
    expect((marketRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: FULL_CASCADE_SPEC.durationMs,
      delay: 0,
      fill: "backwards",
    });
    expect((marketRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: FULL_CASCADE_SPEC.durationMs,
      delay: FULL_CASCADE_SPEC.markets.capMs,
      fill: "backwards",
    });

    // Late arrival past INTRO_JOIN_MS must appear directly without animation
    resetIntroForTests();
    document.documentElement.setAttribute(INTRO_T0_ATTR, "100");
    vi.spyOn(performance, "now").mockReturnValue(100 + INTRO_JOIN_MS + 1);
    expect(introWindowOpen()).toBe(false);
    const lateMarkets = makeRows(4);
    expect(playIntroCascade("markets", lateMarkets)).toBe(0);
    expect(lateMarkets[0].animate).not.toHaveBeenCalled();
  });

  it("preserves Round 2 slowed lite tier (~1.3x, +20ms) on SPA return <= 1000ms", () => {
    expect(armReturnIntro()).toBe(false);
    consumeIntro();

    document.documentElement.classList.add(INTRO_CLASS, INTRO_FULL_CLASS);
    expect(armReturnIntro()).toBe(false);
    document.documentElement.classList.remove(INTRO_CLASS, INTRO_FULL_CLASS);

    mockMatchMedia(true);
    expect(armReturnIntro()).toBe(false);
    mockMatchMedia(false);

    vi.spyOn(performance, "now").mockReturnValue(5000);
    expect(armReturnIntro()).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(introWindowOpen(5000)).toBe(true);
    expect(armReturnIntro()).toBe(false);

    vi.spyOn(performance, "now").mockReturnValue(5020);
    const priceRows = makeRows(6);
    expect(playIntroCascade("prices", priceRows)).toBe(6);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 390,
      delay: 220,
      fill: "backwards",
    });
    expect((priceRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 390,
      delay: 220 + 240,
      fill: "backwards",
    });

    vi.spyOn(performance, "now").mockReturnValue(5050);
    const marketRows = makeRows(6);
    expect(playIntroCascade("markets", marketRows)).toBe(6);
    expect((marketRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 390,
      delay: 360,
      fill: "backwards",
    });
    expect((marketRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 390,
      delay: 360 + 180,
      fill: "backwards",
    });

    expect(introWindowOpen(5000 + LITE_JOIN_MS + 1)).toBe(false);
  });

  it("skips rows outside viewport and disables cascade when reduced motion is active", () => {
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");
    vi.spyOn(performance, "now").mockReturnValue(200);

    const mixed = [...makeRows(2, 200), ...makeRows(2, 1200)];
    expect(playIntroCascade("markets", mixed)).toBe(2);
    expect(mixed[2].animate).not.toHaveBeenCalled();

    resetIntroForTests();
    mockMatchMedia(true);
    expect(playIntroCascade("prices", makeRows(3))).toBe(0);
  });

  it("watches scope and header animations, cleans all intro classes on finish, and cancels active rows on consumeIntro", async () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");

    let resolveScope!: () => void;
    let resolveHeader!: () => void;
    const scopeFinished = new Promise<void>((r) => {
      resolveScope = r;
    });
    const headerFinished = new Promise<void>((r) => {
      resolveHeader = r;
    });

    const scope = document.createElement("div");
    scope.getAnimations = () =>
      [{ animationName: "intro-line-full", finished: scopeFinished } as unknown as Animation];

    const header = document.createElement("header");
    header.className = "app-header";
    header.getAnimations = () =>
      [{ animationName: "intro-opacity-in", finished: headerFinished } as unknown as Animation];
    document.body.appendChild(header);

    releaseIntroWhenDone(scope);
    resolveScope();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(true);

    resolveHeader();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);

    resetIntroForTests();
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");
    vi.spyOn(performance, "now").mockReturnValue(100);
    const rows = makeRows(2);
    playIntroCascade("prices", rows);
    const firstAnim = (rows[0].animate as ReturnType<typeof vi.fn>).mock.results[0].value;

    consumeIntro();
    expect(firstAnim.cancel).toHaveBeenCalledTimes(1);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
    expect(introWindowOpen(0)).toBe(false);
  });

  it("enforces hard safety timeouts (2000ms full / 1000ms lite) if animations stall", () => {
    vi.useFakeTimers();

    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");
    vi.spyOn(performance, "now").mockReturnValue(0);
    const stalledScope = document.createElement("div");
    stalledScope.getAnimations = () =>
      [{ animationName: "intro-curtain-out", finished: new Promise<void>(() => {}) } as unknown as Animation];

    releaseIntroWhenDone(stalledScope);
    vi.advanceTimersByTime(FULL_SAFETY_MS - 1);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();

    consumeIntro();
    vi.spyOn(performance, "now").mockReturnValue(0);
    expect(armReturnIntro()).toBe(true);
    releaseIntroWhenDone(stalledScope);
    vi.advanceTimersByTime(LITE_SAFETY_MS - 1);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(false);
  });

  it("locks globals.css to Round 3 FLIP timing, removes intro-word-sink, and keeps Round 2 lite timings", () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), "src/app/globals.css"), "utf8");

    // Round 2 micro-sink keyframes must be removed
    expect(css).not.toContain("intro-word-sink");
    expect(css).not.toContain("nav-in");

    // 0–250ms wordmark fade-in (opacity 0->1, ease-out)
    expect(css).toContain("intro-word-in 250ms ease-out 0ms backwards");
    // 1500–1950ms curtain dissolve (450ms)
    expect(css).toContain("intro-curtain-out 450ms cubic-bezier(0.4, 0, 0.2, 1) 1500ms forwards");
    // Header brand-word linear handoff (1790–1890ms)
    expect(css).toContain("intro-opacity-in 100ms cubic-bezier(0, 0, 1, 1) 1790ms backwards");
    // Fallback wordmark dissolve if JS flight didn't run (1850–1950ms)
    expect(css).toContain("intro-word-fallback-out 100ms cubic-bezier(0, 0, 1, 1) 1850ms forwards");
    // Hero title lines (450ms, +60ms stagger: 1480ms & 1540ms <= 2000ms)
    expect(css).toContain("intro-line-full 450ms cubic-bezier(0.22, 0.8, 0.3, 1) 1480ms backwards");
    expect(css).toContain("intro-line-full 450ms cubic-bezier(0.22, 0.8, 0.3, 1) 1540ms backwards");
    // Price panel & live body fade (400ms, 1590–1990ms <= 2000ms)
    expect(css).toContain("intro-rise-10 400ms cubic-bezier(0.16, 1, 0.3, 1) 1590ms backwards");
    expect(css).toContain("intro-rise-8 400ms cubic-bezier(0.16, 1, 0.3, 1) 1590ms backwards");
    // Lite tier preserved unchanged from Round 2
    expect(css).toContain("intro-rise-5 285ms cubic-bezier(0.22, 0.8, 0.3, 1) 0ms backwards");
    expect(css).toContain("intro-line-lite 545ms cubic-bezier(0.22, 0.8, 0.3, 1) 50ms backwards");
    expect(css).toContain("intro-line-lite 545ms cubic-bezier(0.22, 0.8, 0.3, 1) 125ms backwards");
    expect(css).toContain("intro-rise-10 440ms cubic-bezier(0.16, 1, 0.3, 1) 390ms backwards");
  });
});
