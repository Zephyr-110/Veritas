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
import { HomeIntroStage, INTRO_STAGE_END_MS } from "@/components/home-intro-stage";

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

describe("HomeIntroStage (Round 2)", () => {
  it("stays mounted during the 0–1900ms CSS micro-sink & curtain dissolve and unmounts cleanly at 1900ms", () => {
    vi.useFakeTimers();
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");
    vi.spyOn(performance, "now").mockReturnValue(20);

    const { container } = render(<HomeIntroStage />);
    const stage = container.querySelector(".intro-stage");
    expect(stage).not.toBeNull();
    expect(stage?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".intro-curtain")).not.toBeNull();
    expect(container.querySelector(".intro-wordmark-glyph")).toHaveTextContent("Veritas");

    // Still mounted through the 900–1050ms hold beat and 1050–1750ms micro-sink
    act(() => {
      vi.advanceTimersByTime(INTRO_STAGE_END_MS - 25);
    });
    expect(container.querySelector(".intro-stage")).not.toBeNull();

    // Unmounts right at 1900ms when curtain & wordmark dissolve finish
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(container.querySelector(".intro-stage")).toBeNull();
  });

  it("unmounts immediately once CSS intro-* animations inside .intro-stage resolve", async () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    document.documentElement.setAttribute(INTRO_T0_ATTR, "0");
    vi.spyOn(performance, "now").mockReturnValue(0);

    let resolveCurtain!: () => void;
    let resolveWordOut!: () => void;
    const curtainDone = new Promise<void>((r) => {
      resolveCurtain = r;
    });
    const wordOutDone = new Promise<void>((r) => {
      resolveWordOut = r;
    });

    const origGetAnimations = Element.prototype.getAnimations;
    Element.prototype.getAnimations = function () {
      if (this.classList.contains("intro-stage")) {
        return [
          { animationName: "intro-curtain-out", finished: curtainDone } as unknown as Animation,
          { animationName: "intro-word-out", finished: wordOutDone } as unknown as Animation,
        ];
      }
      return [];
    };

    try {
      const { container } = render(<HomeIntroStage />);
      expect(container.querySelector(".intro-stage")).not.toBeNull();

      await act(async () => {
        resolveCurtain();
        await Promise.resolve();
      });
      // Still waiting for word-out
      expect(container.querySelector(".intro-stage")).not.toBeNull();

      await act(async () => {
        resolveWordOut();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector(".intro-stage")).toBeNull();
    } finally {
      Element.prototype.getAnimations = origGetAnimations;
    }
  });

  it("unmounts immediately without animation when prefers-reduced-motion is active", () => {
    document.documentElement.classList.add(JS_CLASS, INTRO_CLASS, INTRO_FULL_CLASS);
    mockMatchMedia(true);
    const { container } = render(<HomeIntroStage />);
    expect(container.querySelector(".intro-stage")).toBeNull();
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
