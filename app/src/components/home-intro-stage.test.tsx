import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import {
  INTRO_ABORT_EVENT,
  INTRO_CLASS,
  INTRO_FULL_CLASS,
  INTRO_LITE_CLASS,
  INTRO_READY_EVENT,
  INTRO_T0_ATTR,
  INTRO_WAIT_CLASS,
  JS_CLASS,
  consumeIntro,
  resetIntroForTests,
} from "@/lib/intro";
import { HomeIntroStage, CURTAIN_END_MS } from "@/components/home-intro-stage";

function rect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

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

beforeEach(() => {
  resetIntroForTests();
  document.documentElement.className = "";
  document.documentElement.removeAttribute(INTRO_T0_ATTR);
  document.body.innerHTML = "";
  Object.defineProperty(document, "fonts", { value: undefined, configurable: true, writable: true });
  mockMatchMedia(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("HomeIntroStage (Stage-ready T0 + Round 4 1100ms FLIP)", () => {
  it("computes exact 1100ms FLIP flight (1000–2100ms, opacity 1) into .header-brand .brand-word and unmounts after 2100–2200ms handoff", async () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");
    vi.spyOn(performance, "now").mockReturnValue(20);

    const header = document.createElement("header");
    header.className = "app-header";
    const brand = document.createElement("a");
    brand.className = "header-brand";
    const word = document.createElement("span");
    word.className = "brand-word";
    word.getBoundingClientRect = () => rect(239, 14, 55.38, 28);
    brand.appendChild(word);
    header.appendChild(brand);
    document.body.appendChild(header);

    let resolveFade!: () => void;
    const fadeFinished = new Promise<void>((r) => {
      resolveFade = r;
    });

    const animateCalls: Array<{ keyframes: Keyframe[]; options: KeyframeAnimationOptions }> = [];
    const origAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = vi.fn(function (
      this: HTMLElement,
      keyframes: Keyframe[],
      options?: number | KeyframeAnimationOptions
    ) {
      const opts = (typeof options === "object" ? options : {}) as KeyframeAnimationOptions;
      animateCalls.push({ keyframes, options: opts });
      const idx = animateCalls.length;
      return {
        finished: idx === 2 ? fadeFinished : Promise.resolve(),
        cancel: vi.fn(),
      } as unknown as Animation;
    }) as unknown as typeof HTMLElement.prototype.animate;

    const origRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.classList.contains("intro-wordmark")) {
        return rect(955 - 332.22 / 2, 540 - 168 / 2, 332.22, 168);
      }
      return origRect.call(this);
    };

    try {
      const { container } = render(<HomeIntroStage />);
      expect(container.querySelector(".intro-stage")).not.toBeNull();
      expect(container.querySelector(".intro-stage")).toHaveClass("intro-stage--hydrated");
      expect(animateCalls).toHaveLength(2);

      // Flight: 1000 - 20 = 980ms delay, 1100ms duration, cubic-bezier(0.22, 1, 0.36, 1)
      expect(animateCalls[0].keyframes).toEqual([
        { transform: "translate3d(0, 0, 0) scale(1)" },
        { transform: "translate3d(-688.31px, -512.00px, 0) scale(0.1667)" },
      ]);
      expect(animateCalls[0].options).toMatchObject({
        delay: 980,
        duration: 1100,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "forwards",
      });

      // Handoff opacity fade starts only at landing (2100 - 20 = 2080ms), 100ms linear
      expect(animateCalls[1].keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);
      expect(animateCalls[1].options).toMatchObject({
        delay: 2080,
        duration: 100,
        easing: "cubic-bezier(0, 0, 1, 1)",
        fill: "forwards",
      });

      await act(async () => {
        resolveFade();
        await Promise.resolve();
      });
      expect(container.querySelector(".intro-stage")).toBeNull();
    } finally {
      HTMLElement.prototype.animate = origAnimate;
      HTMLElement.prototype.getBoundingClientRect = origRect;
    }
  });

  it("stays mounted during intro-wait on cold hydration, adopts flight on veritas:intro-ready, and unmounts on handoff or abort", async () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_WAIT_CLASS);
    vi.spyOn(performance, "now").mockReturnValue(1900);

    const { container } = render(<HomeIntroStage />);
    expect(container.querySelector(".intro-stage")).not.toBeNull();

    // Cold font finishes late at t = 1900ms and head script dispatches veritas:intro-ready
    let resolveHandoff!: () => void;
    const handoffFinished = new Promise<void>((r) => {
      resolveHandoff = r;
    });
    window.__veritasIntroFlight = {
      anims: [
        { finished: Promise.resolve(), cancel: vi.fn() } as unknown as Animation,
        { finished: handoffFinished, cancel: vi.fn() } as unknown as Animation,
      ],
      timers: [],
      done: false,
      doneAt: 2200,
    };
    document.documentElement.setAttribute(INTRO_T0_ATTR, "1900");
    document.documentElement.classList.remove(INTRO_WAIT_CLASS);
    document.documentElement.classList.add(INTRO_FULL_CLASS);

    act(() => {
      window.dispatchEvent(new Event(INTRO_READY_EVENT));
    });
    expect(container.querySelector(".intro-stage")).not.toBeNull();
    expect(container.querySelector(".intro-stage")).toHaveClass("intro-stage--hydrated");

    await act(async () => {
      resolveHandoff();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector(".intro-stage")).toBeNull();

    // Abort path (e.g. blocked font or 4000ms watchdog) unmounts immediately
    resetIntroForTests();
    document.documentElement.className = "";
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_WAIT_CLASS);
    const second = render(<HomeIntroStage />);
    expect(second.container.querySelector(".intro-stage")).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event(INTRO_ABORT_EVENT));
    });
    expect(second.container.querySelector(".intro-stage")).toBeNull();
  });

  it("falls back cleanly on <640px when .brand-word is hidden (width 0) and unmounts at 1850ms", () => {
    vi.useFakeTimers();
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");
    vi.spyOn(performance, "now").mockReturnValue(0);

    const header = document.createElement("header");
    header.className = "app-header";
    const brand = document.createElement("a");
    brand.className = "header-brand";
    const word = document.createElement("span");
    word.className = "brand-word";
    word.getBoundingClientRect = () => rect(0, 0, 0, 0);
    brand.appendChild(word);
    header.appendChild(brand);
    document.body.appendChild(header);

    const animateCalls: Array<{ keyframes: Keyframe[]; options: KeyframeAnimationOptions }> = [];
    const origAnimate = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = vi.fn(function (
      this: HTMLElement,
      keyframes: Keyframe[],
      options?: number | KeyframeAnimationOptions
    ) {
      animateCalls.push({
        keyframes,
        options: (typeof options === "object" ? options : {}) as KeyframeAnimationOptions,
      });
      return { finished: Promise.resolve(), cancel: vi.fn() } as unknown as Animation;
    }) as unknown as typeof HTMLElement.prototype.animate;

    try {
      const { container } = render(<HomeIntroStage />);
      expect(animateCalls).toHaveLength(1);
      expect(animateCalls[0].keyframes).toEqual([
        { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
        { opacity: 0, transform: "translate3d(0, -18px, 0) scale(0.92)" },
      ]);
      expect(animateCalls[0].options).toMatchObject({
        delay: 1000,
        duration: 600,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "forwards",
      });

      act(() => {
        vi.advanceTimersByTime(CURTAIN_END_MS - 20);
      });
      expect(container.querySelector(".intro-stage")).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(25);
      });
      expect(container.querySelector(".intro-stage")).toBeNull();
    } finally {
      HTMLElement.prototype.animate = origAnimate;
    }
  });

  it("arms lite tier and unmounts immediately on SPA return without intro-wait or intro-full", () => {
    consumeIntro();
    const { container } = render(<HomeIntroStage />);
    expect(container.querySelector(".intro-stage")).toBeNull();
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
  });
});
