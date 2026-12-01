import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  FULL_CASCADE_SPEC,
  FULL_SAFETY_MS,
  INTRO_ABORT_EVENT,
  INTRO_CLASS,
  INTRO_FULL_CLASS,
  INTRO_HEAD_SCRIPT,
  INTRO_JOIN_MS,
  INTRO_LITE_CLASS,
  INTRO_READY_EVENT,
  INTRO_T0_ATTR,
  INTRO_WAIT_CLASS,
  JS_CLASS,
  LITE_CASCADE_SPEC,
  LITE_JOIN_MS,
  LITE_SAFETY_MS,
  ROW_CASCADE_MAX_MS,
  ROW_DURATION_MS,
  ROW_RISE_PX,
  ROW_STAGGER_MS,
  WAIT_SAFETY_MS,
  armReturnIntro,
  cascadeDelay,
  computeFlightSchedule,
  computeStageSafetyMs,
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
    document.body.appendChild(el);
    return el;
  });
}

function mountMockStageDom() {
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

  return { stage, curtain, wm, header, bw, animateCalls };
}

beforeEach(() => {
  resetIntroForTests();
  document.documentElement.className = "";
  document.documentElement.removeAttribute(INTRO_T0_ATTR);
  document.body.innerHTML = "";
  Object.defineProperty(document, "fonts", { value: undefined, configurable: true, writable: true });
  window.history.replaceState(null, "", "/");
  Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
  mockMatchMedia(false);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("intro choreography contract (Stage-ready T0 + Round 4 unified beat)", () => {
  it("computes stage-relative flight and safety schedules cleanly for warm and late-ready starts", () => {
    // Warm or late cold-start right at stage-ready t0 (elapsedSinceReady = 0): full unpenalized beat
    expect(computeFlightSchedule(0)).toEqual({
      flightDelay: 1000,
      flightDuration: 1100,
      handoffDelay: 2100,
      handoffDuration: 100,
      doneAt: 2200,
    });
    // Mid-hold hydration (elapsedSinceReady = 300ms): still departs at exact 1000ms for full 1100ms
    expect(computeFlightSchedule(300)).toEqual({
      flightDelay: 700,
      flightDuration: 1100,
      handoffDelay: 1800,
      handoffDuration: 100,
      doneAt: 2200,
    });
    // Stage-relative safety timeouts
    expect(computeStageSafetyMs(0, FULL_SAFETY_MS)).toBe(2400);
    expect(computeStageSafetyMs(400, FULL_SAFETY_MS)).toBe(2000);
    expect(computeStageSafetyMs(2390, FULL_SAFETY_MS)).toBe(50);
    expect(computeStageSafetyMs(3000, FULL_SAFETY_MS)).toBe(2400);
  });

  it("head script enters intro-wait on / before stage DOM mounts, and omits intro on reduced motion or non-home routes", () => {
    expect(INTRO_HEAD_SCRIPT).toContain("d.classList.add('js')");
    expect(INTRO_HEAD_SCRIPT).toContain("d.classList.add('intro','intro-wait')");
    expect(INTRO_HEAD_SCRIPT).toContain("d.classList.add('intro-full')");

    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();

    // Reduced motion omits intro entirely
    resetIntroForTests();
    document.documentElement.className = "";
    mockMatchMedia(true);
    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);

    // Non-home route omits intro entirely
    resetIntroForTests();
    document.documentElement.className = "";
    mockMatchMedia(false);
    window.history.replaceState(null, "", "/markets");
    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(false);
  });

  it("defers stage start on cold load until Newsreader 600 finishes loading (even 2300ms late) and still plays the full 1100ms FLIP flight without late penalty", async () => {
    vi.useFakeTimers();
    let nowMs = 30;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);

    const { stage, animateCalls } = mountMockStageDom();

    let resolveFont!: (faces: unknown[]) => void;
    const fontPromise = new Promise<unknown[]>((r) => {
      resolveFont = r;
    });
    const loadSpy = vi.fn().mockReturnValue(fontPromise);
    Object.defineProperty(document, "fonts", {
      value: { load: loadSpy },
      configurable: true,
    });

    const readySpy = vi.fn();
    window.addEventListener(INTRO_READY_EVENT, readySpy, { once: true });

    new Function(INTRO_HEAD_SCRIPT)();

    // Waiting for cold font download -> holds black curtain in intro-wait, zero flight started yet
    expect(loadSpy).toHaveBeenCalledWith('600 18px "Newsreader"', "Veritas");
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
    expect(animateCalls).toHaveLength(0);

    // Simulate Slow 4G cold font arriving 2300ms after navigation (past old 920ms/2100ms cutoffs!)
    nowMs = 2330;
    vi.advanceTimersByTime(2300);
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(true);

    resolveFont([{ family: "Newsreader", weight: "600", status: "loaded" }]);
    await Promise.resolve();
    await Promise.resolve();

    // Stage ready = new T0 (2330ms): flips intro-wait -> intro-full and plays full unpenalized 1100ms flight!
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(true);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBe("2330");
    expect(stage.getAttribute("data-intro-flight")).toBe("1");
    expect(readySpy).toHaveBeenCalledTimes(1);

    expect(animateCalls).toHaveLength(2);
    expect(animateCalls[0].keyframes).toEqual([
      { transform: "translate3d(0,0,0) scale(1)" },
      { transform: "translate3d(-560.31px,-422.00px,0) scale(0.1667)" },
    ]);
    expect(animateCalls[0].options).toMatchObject({
      delay: 1000,
      duration: 1100,
      easing: "cubic-bezier(0.22,1,0.36,1)",
      fill: "forwards",
    });
    expect(animateCalls[1].keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);
    expect(animateCalls[1].options).toMatchObject({
      delay: 2100,
      duration: 100,
      easing: "cubic-bezier(0,0,1,1)",
      fill: "forwards",
    });

    // Stage-relative 2400ms safety cap must NOT fire at t=4000ms (mid-flight!); it fires at tReady + 2400ms
    vi.advanceTimersByTime(2399);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(stage.style.display).toBe("none");
  });

  it("aborts cleanly without measuring Georgia when font download is blocked or returns empty", async () => {
    const { stage, animateCalls } = mountMockStageDom();

    Object.defineProperty(document, "fonts", {
      value: { load: vi.fn().mockRejectedValue(new Error("net::ERR_BLOCKED_BY_CLIENT")) },
      configurable: true,
    });

    const abortSpy = vi.fn();
    window.addEventListener(INTRO_ABORT_EVENT, abortSpy, { once: true });

    new Function(INTRO_HEAD_SCRIPT)();
    await Promise.resolve();
    await Promise.resolve();

    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(animateCalls).toHaveLength(0);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
    expect(stage.style.display).toBe("none");

    // Empty faces array (e.g. blocked fonts.css) also aborts cleanly
    resetIntroForTests();
    document.documentElement.className = "";
    document.body.innerHTML = "";
    const second = mountMockStageDom();
    Object.defineProperty(document, "fonts", {
      value: { load: vi.fn().mockResolvedValue([]) },
      configurable: true,
    });
    new Function(INTRO_HEAD_SCRIPT)();
    await Promise.resolve();
    await Promise.resolve();
    expect(second.animateCalls).toHaveLength(0);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(second.stage.style.display).toBe("none");
  });

  it("self-clears stuck curtain at <= 4000ms (WAIT_SAFETY_MS) when font/DOM stalls indefinitely", () => {
    vi.useFakeTimers();
    const { stage, animateCalls } = mountMockStageDom();

    // Font load never settles (simulates stalled network)
    Object.defineProperty(document, "fonts", {
      value: { load: vi.fn().mockReturnValue(new Promise(() => {})) },
      configurable: true,
    });

    const abortSpy = vi.fn();
    window.addEventListener(INTRO_ABORT_EVENT, abortSpy, { once: true });

    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(true);

    vi.advanceTimersByTime(WAIT_SAFETY_MS - 1);
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(true);

    vi.advanceTimersByTime(1);
    expect(abortSpy).toHaveBeenCalledTimes(1);
    expect(animateCalls).toHaveLength(0);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
    expect(stage.style.display).toBe("none");
  });

  it("queues early row cascades and holds releaseIntroWhenDone during intro-wait until veritas:intro-ready fires", async () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_WAIT_CLASS);
    let nowMs = 500;
    vi.spyOn(performance, "now").mockImplementation(() => nowMs);

    // Rows mount early while font is still loading in intro-wait
    const earlyPrices = makeRows(4);
    expect(introWindowOpen()).toBe(true);
    expect(playIntroCascade("prices", earlyPrices)).toBe(0);
    expect(earlyPrices[0].animate).not.toHaveBeenCalled();

    // releaseIntroWhenDone called during intro-wait must NOT clear intro-wait prematurely
    let resolveLine!: () => void;
    const lineFinished = new Promise<void>((r) => {
      resolveLine = r;
    });
    const scope = document.createElement("div");
    scope.getAnimations = () =>
      document.documentElement.classList.contains(INTRO_FULL_CLASS)
        ? [{ animationName: "intro-line-full", finished: lineFinished } as unknown as Animation]
        : [];
    releaseIntroWhenDone(scope);
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(true);

    // Stage becomes ready at t = 1800ms
    nowMs = 1800;
    document.documentElement.setAttribute(INTRO_T0_ATTR, "1800");
    document.documentElement.classList.remove(INTRO_WAIT_CLASS);
    document.documentElement.classList.add(INTRO_FULL_CLASS);
    window.dispatchEvent(new Event(INTRO_READY_EVENT));

    // Queued prices immediately cascade relative to stage-ready t0 (elapsed = 0 -> delay = 1870ms)
    expect(earlyPrices[0].animate).toHaveBeenCalledTimes(1);
    expect((earlyPrices[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      delay: FULL_CASCADE_SPEC.prices.floorMs,
      duration: FULL_CASCADE_SPEC.durationMs,
      fill: "backwards",
    });

    // releaseIntroWhenDone now waits for the newly active intro-line-full animation
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(true);
    resolveLine();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
  });

  it("caps cascade timing so total full <= 2300ms (cap 2400ms, wait cap 4000ms), lite <= 1000ms, and single cascade <= 800ms", () => {
    expect(WAIT_SAFETY_MS).toBe(4000);
    expect(FULL_SAFETY_MS).toBe(2400);
    expect(ROW_RISE_PX).toBeGreaterThanOrEqual(8);
    expect(ROW_RISE_PX).toBeLessThanOrEqual(12);
    expect(ROW_STAGGER_MS).toBeGreaterThanOrEqual(40);
    expect(ROW_STAGGER_MS).toBeLessThanOrEqual(60);
    for (let i = 0; i < 30; i += 1) {
      expect(cascadeDelay(i) + ROW_DURATION_MS).toBeLessThanOrEqual(ROW_CASCADE_MAX_MS);
    }

    expect(
      FULL_CASCADE_SPEC.prices.floorMs + FULL_CASCADE_SPEC.prices.capMs + FULL_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(2300);
    expect(
      FULL_CASCADE_SPEC.markets.floorMs + FULL_CASCADE_SPEC.markets.capMs + FULL_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(2300);

    expect(
      LITE_CASCADE_SPEC.prices.floorMs + LITE_CASCADE_SPEC.prices.capMs + LITE_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(LITE_SAFETY_MS);
    expect(
      LITE_CASCADE_SPEC.markets.floorMs + LITE_CASCADE_SPEC.markets.capMs + LITE_CASCADE_SPEC.durationMs
    ).toBeLessThanOrEqual(LITE_SAFETY_MS);
  });

  it("applies full-tier tail floor delays (1870/1890ms), starts immediately after floor, and skips late arrivals", () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "100");
    vi.spyOn(performance, "now").mockReturnValue(500);

    const priceRows = makeRows(6);
    expect(playIntroCascade("prices", priceRows)).toBe(6);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual([
      { opacity: 0, transform: `translate3d(0, ${ROW_RISE_PX}px, 0)` },
      { opacity: 1, transform: "none" },
    ]);
    expect((priceRows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: FULL_CASCADE_SPEC.durationMs,
      delay: 1470,
      fill: "backwards",
    });
    expect((priceRows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: FULL_CASCADE_SPEC.durationMs,
      delay: 1470 + FULL_CASCADE_SPEC.prices.capMs,
      fill: "backwards",
    });

    expect(playIntroCascade("prices", makeRows(6))).toBe(0);

    vi.spyOn(performance, "now").mockReturnValue(2100);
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

    resetIntroForTests();
    document.documentElement.setAttribute(INTRO_T0_ATTR, "100");
    vi.spyOn(performance, "now").mockReturnValue(100 + INTRO_JOIN_MS + 1);
    expect(introWindowOpen()).toBe(false);
    const lateMarkets = makeRows(4);
    expect(playIntroCascade("markets", lateMarkets)).toBe(0);
    expect(lateMarkets[0].animate).not.toHaveBeenCalled();
  });

  it("preserves slowed lite tier (~1.3x, +20ms) on SPA return <= 1000ms without interference from intro-wait", () => {
    expect(armReturnIntro()).toBe(false);
    consumeIntro();

    document.documentElement.classList.add(INTRO_CLASS, INTRO_WAIT_CLASS);
    expect(armReturnIntro()).toBe(false);
    document.documentElement.classList.remove(INTRO_CLASS, INTRO_WAIT_CLASS);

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
    expect(document.documentElement.classList.contains(INTRO_WAIT_CLASS)).toBe(false);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
    expect(introWindowOpen(0)).toBe(false);
  });

  it("enforces stage-relative hard safety timeouts (2400ms full / 1000ms lite) if animations stall", () => {
    vi.useFakeTimers();

    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "1800");
    vi.spyOn(performance, "now").mockReturnValue(1800);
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

  it("locks globals.css to intro-wait zero-FOUC hold, Round 4 relative timings, and untouched lite tier", () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), "src/app/globals.css"), "utf8");

    expect(css).not.toContain("intro-word-sink");
    expect(css).not.toContain("nav-in");

    // Phase 1 wait rules (curtain visible, wordmark hidden until font ready)
    expect(css).toContain("html.intro-wait .intro-stage");
    expect(css).toContain("html.intro-wait .intro-wordmark-glyph");

    // Round 4 relative timings unchanged
    expect(css).toContain("intro-word-in 250ms ease-out 0ms backwards");
    expect(css).toContain("intro-curtain-out 600ms cubic-bezier(0.4, 0, 0.2, 1) 1250ms forwards");
    expect(css).toContain("intro-opacity-in 100ms cubic-bezier(0, 0, 1, 1) 2040ms backwards");
    expect(css).toContain("intro-word-fallback-out 100ms cubic-bezier(0, 0, 1, 1) 2100ms forwards");
    expect(css).toContain("intro-line-full 450ms cubic-bezier(0.22, 0.8, 0.3, 1) 1500ms backwards");
    expect(css).toContain("intro-line-full 450ms cubic-bezier(0.22, 0.8, 0.3, 1) 1560ms backwards");
    expect(css).toContain("intro-rise-10 400ms cubic-bezier(0.16, 1, 0.3, 1) 1850ms backwards");
    expect(css).toContain("intro-rise-8 400ms cubic-bezier(0.16, 1, 0.3, 1) 1850ms backwards");
    // Lite tier completely untouched
    expect(css).toContain("intro-rise-5 285ms cubic-bezier(0.22, 0.8, 0.3, 1) 0ms backwards");
    expect(css).toContain("intro-line-lite 545ms cubic-bezier(0.22, 0.8, 0.3, 1) 50ms backwards");
    expect(css).toContain("intro-line-lite 545ms cubic-bezier(0.22, 0.8, 0.3, 1) 125ms backwards");
    expect(css).toContain("intro-rise-10 440ms cubic-bezier(0.16, 1, 0.3, 1) 390ms backwards");
  });
});
