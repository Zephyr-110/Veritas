import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor } from "@testing-library/react";
import { LocaleProvider } from "@/i18n/provider";

const fetchCandles = vi.hoisted(() => vi.fn());

vi.mock("@/lib/chart", () => ({
  fetchCandles,
}));

const { PriceChartCard } = await import("@/components/market-visuals");

const SAMPLE_CANDLES = [
  { time: 1_767_225_000, open: 94_500, high: 94_900, low: 94_200, close: 94_800 }, // below 95,000
  { time: 1_767_225_060, open: 94_800, high: 95_400, low: 94_700, close: 95_200 }, // above 95,000
  { time: 1_767_225_120, open: 95_200, high: 95_300, low: 94_600, close: 94_700 }, // below 95,000 (last)
];

beforeEach(() => {
  fetchCandles.mockReset().mockResolvedValue(SAMPLE_CANDLES);
});

afterEach(() => {
  cleanup();
});

describe("PriceChartCard settleAbove shading & candle polarity", () => {
  it("colors above-threshold YES (green) and below-threshold NO (red) when settleAbove=true", async () => {
    const { container } = render(
      <LocaleProvider>
        <PriceChartCard
          pair="BTC-USD"
          symbol="BTC/USD"
          expiry={1_767_225_600}
          durationSec={900}
          thresholdValue={95_000}
          thresholdLabel="95,000"
          settleAbove={true}
        />
      </LocaleProvider>
    );

    await waitFor(() => expect(container.querySelector("svg")).not.toBeNull());
    expect(container.querySelector('rect[data-zone="above"]')).toHaveAttribute("fill", "var(--yes)");
    expect(container.querySelector('rect[data-zone="below"]')).toHaveAttribute("fill", "var(--no)");

    // 3 candle bodies: [below, above, below] -> [no, yes, no]
    const candleBodies = Array.from(container.querySelectorAll("g > rect")).filter(
      (el) => !el.closest('[data-threshold-pill="true"]')
    );
    expect(candleBodies.map((el) => el.getAttribute("fill"))).toEqual([
      "var(--no)",
      "var(--yes)",
      "var(--no)",
    ]);

    // Last price is below threshold -> NO (red) dot
    const dots = container.querySelectorAll("svg > circle");
    expect(dots[0]).toHaveAttribute("fill", "var(--no)");
    expect(dots[2]).toHaveAttribute("fill", "var(--no)");
  });

  it("inverts shading and candle colors for Below markets (settleAbove=false)", async () => {
    const { container } = render(
      <LocaleProvider>
        <PriceChartCard
          pair="BTC-USD"
          symbol="BTC/USD"
          expiry={1_767_225_600}
          durationSec={900}
          thresholdValue={95_000}
          thresholdLabel="95,000"
          settleAbove={false}
        />
      </LocaleProvider>
    );

    await waitFor(() => expect(container.querySelector("svg")).not.toBeNull());
    expect(container.querySelector('rect[data-zone="above"]')).toHaveAttribute("fill", "var(--no)");
    expect(container.querySelector('rect[data-zone="below"]')).toHaveAttribute("fill", "var(--yes)");

    // 3 candle bodies: [below, above, below] -> [yes, no, yes]
    const candleBodies = Array.from(container.querySelectorAll("g > rect")).filter(
      (el) => !el.closest('[data-threshold-pill="true"]')
    );
    expect(candleBodies.map((el) => el.getAttribute("fill"))).toEqual([
      "var(--yes)",
      "var(--no)",
      "var(--yes)",
    ]);

    // Last price is below threshold -> YES (green) dot
    const dots = container.querySelectorAll("svg > circle");
    expect(dots[0]).toHaveAttribute("fill", "var(--yes)");
    expect(dots[2]).toHaveAttribute("fill", "var(--yes)");
  });
});
