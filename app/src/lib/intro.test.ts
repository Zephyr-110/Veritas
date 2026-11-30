import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  INTRO_CLASS,
  INTRO_HEAD_SCRIPT,
  INTRO_JOIN_MS,
  INTRO_T0_ATTR,
  JS_CLASS,
  ROW_CASCADE_MAX_MS,
  ROW_DURATION_MS,
  ROW_RISE_PX,
  ROW_STAGGER_MS,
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
    el.animate = vi.fn().mockReturnValue({ finished: Promise.resolve() });
    return el;
  });
}

beforeEach(() => {
  resetIntroForTests();
  document.documentElement.className = "";
  document.documentElement.removeAttribute(INTRO_T0_ATTR);
  window.history.replaceState(null, "", "/");
  Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
  mockMatchMedia(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("intro choreography contract", () => {
  it("head script adds js + intro on / when reduced motion is off, and omits intro when reduced motion is on", () => {
    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(true);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).not.toBeNull();

    document.documentElement.className = "";
    document.documentElement.removeAttribute(INTRO_T0_ATTR);
    mockMatchMedia(true);
    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
  });

  it("head script does not arm intro when landing on a non-home route", () => {
    window.history.replaceState(null, "", "/markets");
    new Function(INTRO_HEAD_SCRIPT)();
    expect(document.documentElement.classList.contains(JS_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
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

  it("plays row cascade once within window using only transform & opacity, and skips late arrivals", () => {
    document.documentElement.setAttribute(INTRO_T0_ATTR, "100");
    vi.spyOn(performance, "now").mockReturnValue(400);

    const rows = makeRows(6);
    expect(playIntroCascade("prices", rows)).toBe(6);
    expect((rows[0].animate as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual([
      { opacity: 0, transform: `translateY(${ROW_RISE_PX}px)` },
      { opacity: 1, transform: "none" },
    ]);
    expect((rows[5].animate as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      duration: ROW_DURATION_MS,
      delay: 5 * ROW_STAGGER_MS,
      fill: "backwards",
    });

    // Second call for same slot must not replay
    expect(playIntroCascade("prices", makeRows(6))).toBe(0);

    // Late arrival past INTRO_JOIN_MS must appear directly without animation
    vi.spyOn(performance, "now").mockReturnValue(100 + INTRO_JOIN_MS + 1);
    expect(introWindowOpen()).toBe(false);
    const lateMarkets = makeRows(4);
    expect(playIntroCascade("markets", lateMarkets)).toBe(0);
    expect(lateMarkets[0].animate).not.toHaveBeenCalled();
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

  it("releases html.intro when intro animations finish and consumes on route leave", async () => {
    document.documentElement.classList.add(INTRO_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");
    let resolveAnim!: () => void;
    const finished = new Promise<void>((r) => {
      resolveAnim = r;
    });
    const scope = document.createElement("div");
    scope.getAnimations = () =>
      [{ animationName: "intro-mask-up", finished } as unknown as Animation];

    releaseIntroWhenDone(scope);
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(true);
    resolveAnim();
    await Promise.resolve();
    await Promise.resolve();
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);

    document.documentElement.classList.add(INTRO_CLASS);
    consumeIntro();
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(false);
    expect(document.documentElement.getAttribute(INTRO_T0_ATTR)).toBeNull();
    expect(introWindowOpen(0)).toBe(false);
  });
});
