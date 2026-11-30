import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import {
  INTRO_CLASS,
  INTRO_FULL_CLASS,
  INTRO_LITE_CLASS,
  INTRO_T0_ATTR,
  JS_CLASS,
  consumeIntro,
  resetIntroForTests,
} from "@/lib/intro";
import { HomeIntroStage } from "@/components/home-intro-stage";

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
  mockMatchMedia(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("HomeIntroStage", () => {
  it("computes exact FLIP transform toward .header-brand .brand-word on >=640px and unmounts on handoff end", async () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");
    vi.spyOn(performance, "now").mockReturnValue(20);

    // Mount mock header target matching 1920x1080 measured metrics from spec Section 5.2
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
        // 1920x1080 center (955, 540), box 332.22 x 168
        return rect(955 - 332.22 / 2, 540 - 168 / 2, 332.22, 168);
      }
      return origRect.call(this);
    };

    try {
      const { container } = render(<HomeIntroStage />);
      expect(container.querySelector(".intro-stage")).not.toBeNull();
      expect(container.querySelector(".intro-stage")).toHaveClass("intro-stage--hydrated");
      expect(animateCalls).toHaveLength(2);

      // Flight animation: translate3d(-688.31px, -512.00px, 0) scale(0.1667)
      expect(animateCalls[0].keyframes).toEqual([
        { transform: "translate3d(0, 0, 0) scale(1)" },
        { transform: "translate3d(-688.31px, -512.00px, 0) scale(0.1667)" },
      ]);
      expect(animateCalls[0].options).toMatchObject({
        delay: 500,
        duration: 580,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "forwards",
      });

      // Handoff opacity fade: 1060 - 20 = 1040ms delay, 100ms linear
      expect(animateCalls[1].keyframes).toEqual([{ opacity: 1 }, { opacity: 0 }]);
      expect(animateCalls[1].options).toMatchObject({
        delay: 1040,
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

  it("uses subtle in-place lift fade-out on <640px when .brand-word is hidden (width 0) and unmounts at 1020ms", () => {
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
        delay: 520,
        duration: 380,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
        fill: "forwards",
      });

      // Curtain finishes at 1020ms — stage stays mounted through 900ms until 1020ms
      act(() => {
        vi.advanceTimersByTime(1000);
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

  it("arms lite tier and unmounts immediately on SPA return without intro-full", () => {
    consumeIntro();
    const { container } = render(<HomeIntroStage />);
    expect(container.querySelector(".intro-stage")).toBeNull();
    expect(document.documentElement.classList.contains(INTRO_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_LITE_CLASS)).toBe(true);
    expect(document.documentElement.classList.contains(INTRO_FULL_CLASS)).toBe(false);
  });
});
