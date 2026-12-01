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

describe("intro choreography contract (Round 2)", () => {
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

  it("caps cascade timing so total full <= 2000ms, lite <= 1000ms, and single cascade <= 800ms", () => {
    expect(ROW_RISE_PX).toBeGreaterThanOrEqual(8);
    expect(ROW_RISE_PX).toBeLessThanOrEqual(12);
    expect(ROW_STAGGER_MS).toBeGreaterThanOrEqual(40);
    expect(ROW_STAGGER_MS).toBeLessThanOrEqual(60);
    for (let i = 0; i < 30; i += 1) {
      expect(cascadeDelay(i) + ROW_DURATION_MS).toBeLessThanOrEqual(ROW_CASCADE_MAX_MS);
    }

    // Full tier row cascades complete within 2000ms
    expect(
      FULL_CASCADE_SPEC.prices.floorMs + FULL_CASCADE_SPEC.prices.capMs + FULL_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(FULL_SAFETY_MS);
    expect(
      FULL_CASCADE_SPEC.markets.floorMs + FULL_CASCADE_SPEC.markets.capMs + FULL_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(FULL_SAFETY_MS);

    // Lite tier row cascades (~1.3x duration, +20ms stagger) complete within 1000ms
    expect(
      LITE_CASCADE_SPEC.prices.floorMs + LITE_CASCADE_SPEC.prices.capMs + LITE_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(LITE_SAFETY_MS);
    expect(
      LITE_CASCADE_SPEC.markets.floorMs + LITE_CASCADE_SPEC.markets.capMs + LITE_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(LITE_SAFETY_MS);
  });

  it("applies full-tier 1450–1900ms tail floor delays, starts immediately after floor, and skips late arrivals", () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "100");
    // Data arrives during 0–900ms quiet assembly (elapsed = 400ms < prices floor 1540ms -> baseDelay = 1140ms)
    vi.spyOn(performance, "now").mockReturnValue(500);

    const priceRows = makeRows(6);
    expect(playIntroCascade("prices", priceRows)).toBe(6);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual([
      { opacity: 0, transform: `translate3d(0, ${ROW_RISE_PX}px, 0)` },
      { opacity: 1, transform: "none" },
    ]);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: FULL_CASCADE_SPEC.durationMs,
      delay: 1140,
      fill: "backwards",
    });
    expect((priceRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: FULL_CASCADE_SPEC.durationMs,
      delay: 1140 + FULL_CASCADE_SPEC.prices.capMs,
      fill: "backwards",
    });

    // Second call for same slot must not replay
    expect(playIntroCascade("prices", makeRows(6))).toBe(0);

    // Markets arriving after 1580ms floor (elapsed = 1700ms <= 2500ms) start immediately (baseDelay = 0)
    vi.spyOn(performance, "now").mockReturnValue(1800);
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

  it("arms lite tier only after navigating away from / and uses slowed (~1.3x, +20ms) timings <= 1000ms", () => {
    // Initial mount before navigation cannot arm lite tier
    expect(armReturnIntro()).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(false);

    // Navigate away -> marks session navigated
    consumeIntro();

    // If intro-full is active, armReturnIntro must not overwrite it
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

    // Lite prices cascade at elapsed = 20ms (floor 240ms -> baseDelay = 220ms, stagger 60ms, cap 240ms, dur 390ms)
    vi.spyOn(performance, "now").mockReturnValue(5020);
    const priceRows = makeRows(6);
    expect(playIntroCascade("prices", priceRows)).toBe(6);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual([
      { opacity: 0, transform: "translate3d(0, 8px, 0)" },
      { opacity: 1, transform: "none" },
    ]);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 390,
      delay: 220,
      fill: "backwards",
    });
    expect((priceRows[1].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 390,
      delay: 220 + 60,
      fill: "backwards",
    });
    expect((priceRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: 390,
      delay: 220 + 240,
      fill: "backwards",
    });

    // Lite markets cascade at elapsed = 50ms (floor 410ms -> baseDelay = 360ms, cap 180ms, dur 390ms)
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

  it("watches intro animations, cleans all intro classes on finish, and cancels active rows on consumeIntro", async () => {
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
      [{ animationName: "intro-curtain-out", finished: headerFinished } as unknown as Animation];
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

  it("locks globals.css to the exact Round 2 timing specification and fixed header invariant", () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), "src/app/globals.css"), "utf8");

    // 0–250ms wordmark fade-in (opacity 0->1, ease-out)
    expect(css).toContain("intro-word-in 250ms ease-out 0ms backwards");
    // 1050–1750ms wordmark slow micro-sink (-14px->0, 700ms, cubic-bezier(0.16, 1, 0.3, 1), opacity 1)
    expect(css).toContain("translate3d(0, -14px, 0)");
    expect(css).toContain("intro-word-sink 700ms cubic-bezier(0.16, 1, 0.3, 1) 1050ms both");
    // 1750–1900ms wordmark dissolve tail aligned with curtain end
    expect(css).toContain("intro-word-out 150ms ease-out 1750ms forwards");
    // 1450–1900ms curtain dissolve (450ms)
    expect(css).toContain("intro-curtain-out 450ms cubic-bezier(0.4, 0, 0.2, 1) 1450ms forwards");
    // 1450–1960ms hero title lines (450ms, +60ms stagger)
    expect(css).toContain("intro-line-full 450ms cubic-bezier(0.22, 0.8, 0.3, 1) 1450ms backwards");
    expect(css).toContain("intro-line-full 450ms cubic-bezier(0.22, 0.8, 0.3, 1) 1510ms backwards");
    // 1500–1900ms price panel fade (400ms)
    expect(css).toContain("intro-rise-10 400ms cubic-bezier(0.16, 1, 0.3, 1) 1500ms backwards");
    // Lite tier slowed cascade (~1.3x duration, +20ms stagger, <= 1000ms)
    expect(css).toContain("intro-rise-5 285ms cubic-bezier(0.22, 0.8, 0.3, 1) 0ms backwards");
    expect(css).toContain("intro-line-lite 545ms cubic-bezier(0.22, 0.8, 0.3, 1) 50ms backwards");
    expect(css).toContain("intro-line-lite 545ms cubic-bezier(0.22, 0.8, 0.3, 1) 125ms backwards");
    expect(css).toContain("intro-rise-10 440ms cubic-bezier(0.16, 1, 0.3, 1) 390ms backwards");
    // Header must never animate
    expect(css).not.toContain("nav-in");
    expect(css).not.toContain("html.intro-full .app-header");
  });
});
