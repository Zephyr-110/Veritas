"use client";

import { useQuery } from "@tanstack/react-query";
import { FEEDS, formatFeedPrice } from "@/lib/feeds";
import { chartPair, fetch24hSparkline, type SparklineData } from "@/lib/chart";
import { isQuoteStale } from "@/lib/chainlink";
import type { FeedKey } from "@/lib/types";
import { useFeeds } from "@/hooks/use-feeds";
import { useNow } from "@/hooks/use-now";
import { AssetBadge } from "@/components/asset-badge";
import { PriceAge } from "@/components/price-age";
import { Button, StableText, cx } from "@/components/ui";

function CompactSpark({ points, changePct }: SparklineData) {
  if (points.length < 2) return null;
  const w = 54;
  const h = 18;
  const padY = 2;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min;
  const coords = points
    .map((p, i) => {
      const x = (i / (points.length - 1)) * w;
      const y = span > 0 ? padY + (1 - (p - min) / span) * (h - padY * 2) : h / 2;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const stroke =
    changePct == null || Math.abs(changePct) < 0.005
      ? "var(--ink-3)"
      : changePct > 0
        ? "var(--yes)"
        : "var(--no)";
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true" className="block shrink-0">
      <polyline fill="none" stroke={stroke} strokeWidth="1.5" points={coords} />
    </svg>
  );
}

function formatChangePct(pct: number): string {
  const abs = Math.abs(pct);
  const sign = pct > 0.005 ? "+" : pct < -0.005 ? "-" : "";
  return `${sign}${abs.toFixed(2)}%`;
}

export function MobilePriceStrip() {
  const { quotes, ready, error, retry } = useFeeds();
  useNow(1000);
  const nowMs = Date.now();
  const visible = FEEDS.filter((feed) => {
    const q = quotes[feed.key];
    return Boolean(q?.available && q.price != null);
  });
  const anyStale = visible.some((feed) => isQuoteStale(quotes[feed.key], nowMs));
  const keyStr = visible.map((f) => f.key).join(",");

  const { data: sparklines = {} } = useQuery({
    queryKey: ["feed-sparklines-24h", keyStr],
    enabled: visible.length > 0,
    staleTime: 5 * 60 * 1000,
    retry: false,
    queryFn: async () => {
      const results = await Promise.allSettled(
        visible.map(async (f) => {
          const pair = chartPair(f.key);
          if (!pair) return [f.key, null] as const;
          return [f.key, await fetch24hSparkline(pair)] as const;
        })
      );
      const out: Partial<Record<FeedKey, SparklineData>> = {};
      for (const res of results) {
        if (res.status === "fulfilled" && res.value[1]) {
          out[res.value[0]] = res.value[1];
        }
      }
      return out;
    },
  });

  return (
    <section className="stack-2" data-testid="mobile-price-strip">
      <div className="flex items-center justify-between gap-2">
        <span className="home-kicker flex items-center gap-1.5">
          <span
            className={cx(
              "h-1.5 w-1.5 rounded-full",
              !ready ? "bg-zinc-500" : error || anyStale ? "bg-[var(--warn)]" : "live-dot bg-[var(--yes)]"
            )}
          />
          <StableText k="home.prices" />
        </span>
        <span className="text-[11px] text-[var(--ink-3)]">
          <StableText k="home.pricesSrc" align="end" />
        </span>
      </div>

      {!ready ? (
        <div className="m-scroll-x gap-2">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="surface w-[9.5rem] shrink-0 p-3 stack-2">
              <div className="sk h-4 w-16" />
              <div className="sk h-5 w-24" />
              <div className="sk h-3 w-12" />
            </div>
          ))}
        </div>
      ) : !visible.length ? (
        <div className="surface flex items-center justify-between gap-3 p-3.5 text-xs text-zinc-400">
          <StableText k="freshness.feedUnavailable" block />
          <Button type="button" tone="secondary" className="h-8 shrink-0 px-3 text-xs" onClick={() => void retry()}>
            <StableText k="common.retry" align="center" />
          </Button>
        </div>
      ) : (
        <div className="m-scroll-x gap-2 snap-x snap-mandatory">
          {visible.map((feed) => {
            const q = quotes[feed.key];
            const stale = isQuoteStale(q, nowMs);
            const spark = sparklines[feed.key];
            const changeTone =
              spark?.changePct == null || Math.abs(spark.changePct) < 0.005
                ? "text-[var(--ink-3)]"
                : spark.changePct > 0
                  ? "text-[var(--yes)]"
                  : "text-[var(--no)]";

            return (
              <div
                key={feed.key}
                className="surface flex w-[10.25rem] shrink-0 snap-start flex-col justify-between gap-2 p-3"
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <AssetBadge feedKey={feed.key} symbol={feed.symbol} size="sm" />
                    <span className="num truncate text-xs font-semibold text-[var(--ink-strong)]">
                      {feed.symbol.replace("/USD", "")}
                    </span>
                  </div>
                  {spark ? <CompactSpark points={spark.points} changePct={spark.changePct} /> : null}
                </div>

                <div>
                  {stale ? (
                    <div className="text-xs font-medium text-[var(--warn)]">
                      <StableText k="quotes.stale" />
                    </div>
                  ) : (
                    <div className="num text-[15px] font-semibold text-[var(--ink-strong)]">
                      {formatFeedPrice(q.price as number)}
                    </div>
                  )}
                  <div className="mt-0.5 flex items-center justify-between gap-1.5">
                    {spark?.changePct != null ? (
                      <span className={cx("num text-[11px] font-medium", changeTone)}>
                        {formatChangePct(spark.changePct)}
                      </span>
                    ) : (
                      <span className="text-[10px] text-zinc-500">{feed.symbol}</span>
                    )}
                    <PriceAge publishTime={q.publishTime} className="text-[10px] opacity-75" />
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
