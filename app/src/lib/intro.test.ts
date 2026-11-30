import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  FULL_SAFETY_MS,
  INTRO_CLASS,
  INTRO_FULL_CLASS,
  INTRO_HEAD_SCRIPT,
  INTRO_JOIN_MS,
  INTRO_LITE_CLASS,
  INTRO_T0_ATTR,
  JS_CLASS,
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

describe("intro choreography contract", () => {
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

  it("caps cascade timing so total duration stays <= 800ms", () => {
    expect(ROW_RISE_PX).toBeGreaterThanOrEqual(8);
    expect(ROW_RISE_PX).toBeLessThanOrEqual(12);
    expect(ROW_STAGGER_MS).toBeGreaterThanOrEqual(40);
    expect(ROW_STAGGER_MS).toBeLessThanOrEqual(60);
    for (let i = 0; i < 30; i += 1) {
      expect(cascadeDelay(i) + ROW_DURATION_MS).toBeLessThanOrEqual(ROW_CASCADE_MAX_MS);
    }
  });

  it("applies full-tier floor delays before curtain clears, starts immediately after floor, and skips late arrivals", () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "100");
    // Early arrival at t_mount = 300ms (elapsed = 300ms < prices floor 1080ms -> baseDelay = 780ms)
    vi.spyOn(performance, "now").mockReturnValue(400);

    const priceRows = makeRows(6);
    expect(playIntroCascade("prices", priceRows)).toBe(6);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual([
      { opacity: 0, transform: `translate3d(0, ${ROW_RISE_PX}px, 0)` },
      { opacity: 1, transform: "none" },
    ]);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: ROW_DURATION_MS,
      delay: 780,
      fill: "backwards",
    });
    expect((priceRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: ROW_DURATION_MS,
      delay: 780 + 225,
      fill: "backwards",
    });

    // Second call for same slot must not replay
    expect(playIntroCascade("prices", makeRows(6))).toBe(0);

    // Markets arriving after 1280ms floor (elapsed = 1400ms <= 2500ms) start with 0ms baseDelay
    vi.spyOn(performance, "now").mockReturnValue(1500);
    const marketRows = makeRows(7);
    expect(playIntroCascade("markets", marketRows)).toBe(7);
    expect((marketRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: ROW_DURATION_MS,
      delay: 0,
      fill: "backwards",
    });
    // Market slot cap is 200ms (i = 5 -> min(225, 200) = 200)
    expect((marketRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: ROW_DURATION_MS,
      delay: 200,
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

  it("arms lite tier only after navigating away from / and uses lite floor/cap timings", () => {
    // Initial mount before navigation cannot arm lite tier
    expect(armReturnIntro()).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(false);

    // Navigate away -> marks session navigated
    consumeIntro();

    // If intro-full is somehow active, armReturnIntro must not overwrite it
    document.documentElement.classList.add(INTRO_CLASS, INTRO_FULL_CLASS);
    expect(armReturnIntro()).toBe(false);
    document.documentElement.classList.remove(INTRO_CLASS, INTRO_FULL_CLASS);

    // Reduced motion blocks armReturnIntro
    mockMatchMedia(true);
    expect(armReturnIntro()).toBe(false);
    mockMatchMedia(false);

    // Return to "/" with reduced motion off -> arms lite tier
    vi.spyOn(performance, "now").mockReturnValue(5000);
    expect(armReturnIntro()).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(introWindowOpen(5000)).toBe(true);

    // Already armed -> idempotent no-op
    expect(armReturnIntro()).toBe(false);

    // Lite prices cascade at elapsed = 20ms (floor 170ms -> baseDelay = 150ms, cap = 200ms, rise = 8px, dur = 300ms)
    vi.spyOn(performance, "now").mockReturnValue(5020);
    const priceRows = makeRows(6);
    expect(playIntroCascade("prices", priceRows)).toBe(6);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual([
      { opacity: 0, transform: "translate3d(0, 8px, 0)" },
      { opacity: 1, transform: "none" },
    ]);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 300,
      delay: 150,
      fill: "backwards",
    });
    expect((priceRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 300,
      delay: 150 + 200,
      fill: "backwards",
    });

    // Lite markets cascade at elapsed = 50ms (floor 310ms -> baseDelay = 260ms, cap = 160ms)
    vi.spyOn(performance, "now").mockReturnValue(5050);
    const marketRows = makeRows(6);
    expect(playIntroCascade("markets", marketRows)).toBe(6);
    expect((marketRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 300,
      delay: 260,
      fill: "backwards",
    });
    expect((marketRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 300,
      delay: 260 + 160,
      fill: "backwards",
    });

    // Window closes after LITE_JOIN_MS (900ms)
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
    // Header animation is still running -> classes must remain
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(true);

    resolveHeader();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);

    // Mid-flight consumeIntro cancels running WAAPI row animations and removes classes immediately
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

    // Full tier stalled animation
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

    // Lite tier stalled animation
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

  it("head script schedules pre-hydration FLIP wordmark flight on SSR DOM before React hydrates", () => {
    vi.spyOn(performance, "now").mockReturnValue(20);
    const stage = document.createElement("div");
    stage.className = "intro-stage";
    const curtain = document.createElement("div");
    curtain.className = "intro-curtain";
    const wm = document.createElement("span");
    wm.className = "intro-wordmark";
    wm.getBoundingClientRect = () =>
      ({ left: 548.89, top: 366, width: 332.22, height: 168, right: 881.11, bottom: 534, x: 548.89, y: 366, toJSON: () => ({}) }) as DOMRect;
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
      ({ left: 127, top: 14, width: 55.38, height: 28, right: 182.38, bottom: 42, x: 127, y: 14, toJSON: () => ({}) }) as DOMRect;
    brand.appendChild(bw);
    header.appendChild(brand);
    document.body.appendChild(header);
    document.body.appendChild(stage);

    new Function(INTRO_HEAD_SCRIPT)();

    expect(stage.getAttribute("data-intro-flight")).toBe("1");
    expect(animateCalls).toHaveLength(2);
    // 1440x900: dx = -560.31px, dy = -422.00px, scale = 0.1667
    expect(animateCalls[0].keyframes).toEqual([
      { transform: "translate3d(0,0,0) scale(1)" },
      { transform: "translate3d(-560.31px,-422.00px,0) scale(0.1667)" },
    ]);
    expect(animateCalls[0].options).toMatchObject({
      delay: 520,
      duration: 580,
      easing: "cubic-bezier(0.22,1,0.36,1)",
      fill: "forwards",
    });
    expect(animateCalls[1].keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);
    expect(animateCalls[1].options).toMatchObject({
      delay: 1060,
      duration: 100,
      easing: "cubic-bezier(0,0,1,1)",
      fill: "forwards",
    });
    expect(window.__veritasIntroFlight).toBeDefined();
  });
});
