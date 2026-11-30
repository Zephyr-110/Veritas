"use client";

import Link from "next/link";
import { useEffect, useLayoutEffect, useRef } from "react";
import { displayYesPrice, formatExpiredAgo, formatWhen, marketKind, money, questionTitle } from "@/lib/display";
import { formatCents, formatYesNo } from "@/lib/format";
import { isQuoteStale } from "@/lib/chainlink";
import { playIntroCascade } from "@/lib/intro";
import type { MarketView } from "@/lib/markets";
import { useMarketPhaseTime, useVisibleVaults } from "@/hooks/use-markets";
import { useFeeds } from "@/hooks/use-feeds";
import { useNow } from "@/hooks/use-now";
import { feedByState, formatFeedPrice, thresholdToHuman } from "@/lib/feeds";
import { useT } from "@/i18n/provider";
import { AssetBadge } from "./asset-badge";
import { TickingCountdown } from "./live";
import { PriceAge } from "./price-age";
import { Button, Chip, onSpot, StableText, StatusChip } from "./ui";

const EMPTY_MARKETS: MarketView[] = [];
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export function MarketTable({
  markets,
  useIndexedVault = false,
  entrance = "default",
}: {
  markets: MarketView[];
  useIndexedVault?: boolean;
  entrance?: "default" | "intro";
}) {
  const now = useMarketPhaseTime(markets);
  const clockSec = useNow(1000);
  const effectiveNow = clockSec > 0 ? clockSec : now;
  const nowMs = Date.now();
  const vaultFor = useVisibleVaults(useIndexedVault ? EMPTY_MARKETS : markets);
  const { quotes } = useFeeds();
  const t = useT();
  const tableRef = useRef<HTMLDivElement>(null);

  useIsomorphicLayoutEffect(() => {
    if (entrance !== "intro" || !markets.length || !tableRef.current) return;
    playIntroCascade("markets", tableRef.current.querySelectorAll("article"));
  }, [entrance, markets.length]);

  return (
    <div ref={tableRef} onMouseMove={onSpot} className="surface overflow-hidden">
      <div className="market-head text-[11px] uppercase tracking-wider text-zinc-500">
        <div className="c-name text-left">
          <StableText k="markets.colMarket" />
        </div>
        <div className="c-yes text-right">
          <StableText k="markets.colYes" align="end" />
        </div>
        <div className="c-ends text-right">
          <StableText k="markets.colExpiry" align="end" />
        </div>
        <div className="c-pool text-right">
          <StableText k="markets.colLiq" align="end" />
        </div>
        <div className="c-status text-right">
          <StableText k="markets.colStatus" align="end" />
        </div>
        <div className="c-trade text-right">
          <StableText k="markets.colAction" align="end" />
        </div>
      </div>
      {markets.map((market, index) => {
        const vault = useIndexedVault ? market.vault : vaultFor(market);
        const kind = marketKind(market, now);
        const live = kind === "live";
        const yesPrice = displayYesPrice(market);
        const unsettled = kind === "awaiting" || kind === "voidable";
        const expiredLabel =
          unsettled && effectiveNow > 0 ? formatExpiredAgo(market.expiry, effectiveNow) : null;
        const isLegacyV1 = !(market.startTs && market.startTs > 0);
        const isLegacyLive = isLegacyV1 && kind === "live";
        const actionKey =
          kind === "live"
            ? "markets.open"
            : !isLegacyV1 && kind === "awaiting"
              ? "markets.actionSettle"
              : !isLegacyV1 && kind === "voidable"
                ? "markets.actionVoid"
                : "markets.view";
        const feedPreset = feedByState(market.ocr2State);
        const spot = feedPreset ? quotes[feedPreset.key] : undefined;
        const hasSpot = Boolean(live && spot?.available && spot.price != null);
        const spotStale = hasSpot && isQuoteStale(spot, nowMs);
        let spotLine: string | null = null;
        if (hasSpot && !spotStale) {
          const thr = Number(market.threshold) * 10 ** -market.priceDecimals;
          if (thr > 0) {
            const pct = Math.abs(((spot!.price! - thr) / thr) * 100);
            const pctText = pct >= 0.1 ? pct.toFixed(1) : pct.toFixed(2);
            spotLine = t(spot!.price! >= thr ? "markets.spotAbove" : "markets.spotBelow", {
              spot: formatFeedPrice(spot!.price!),
              pct: pctText,
            });
          }
        }
        const href = `/markets/${market.address.toBase58()}`;
        const title = market.title ? questionTitle(market) : t("common.untitled");
        const targetSpec = `${market.feedSymbol} ${market.settleAbove ? "≥" : "<"} ${thresholdToHuman(
          market.threshold,
          market.priceDecimals
        )}`;
        return (
          <article
            key={market.address.toBase58()}
            className={
              entrance === "intro"
                ? "relative border-t border-[var(--hair)] px-5 transition-colors duration-150 hover:bg-white/[0.03]"
                : "row-in relative border-t border-[var(--hair)] px-5 transition-colors duration-150 hover:bg-white/[0.03]"
            }
            style={
              entrance === "intro" ? undefined : { animationDelay: `${Math.min(index, 7) * 50}ms` }
            }
          >
            <Link href={href} className="absolute inset-0 z-10" aria-label={title} />
            <div className="market-row">
              <div className="c-name min-w-0">
                <div className="flex items-start gap-3">
                  <AssetBadge
                    feedKey={market.feedKey}
                    symbol={market.feedSymbol}
                    size="md"
                    className="mt-0.5"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="line-clamp-2 min-w-0 leading-snug text-[15px] font-semibold text-white">
                        {title}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-xs text-zinc-500">
                      <span className="num font-medium text-zinc-300">{targetSpec}</span>
                      {yesPrice != null ? (
                        <span className="whitespace-nowrap lg:hidden">{formatYesNo(yesPrice)}</span>
                      ) : null}
                      {live ? (
                        <span className="lg:hidden">
                          <TickingCountdown expiry={market.expiry} className="text-xs text-zinc-300" />
                        </span>
                      ) : (
                        <span className="inline-flex items-baseline gap-2 lg:hidden">
                          <StatusChip market={market} now={now} compact />
                          {expiredLabel ? (
                            <span className="num font-medium text-[var(--warn)]">{expiredLabel}</span>
                          ) : null}
                        </span>
                      )}
                      {spotLine ? (
                        <span className="hidden items-baseline gap-2 lg:inline-flex">
                          <span className="truncate">{spotLine}</span>
                          <PriceAge
                            publishTime={spot?.publishTime ?? null}
                            className="min-w-[4.25rem] shrink-0 text-left text-[10px]"
                          />
                        </span>
                      ) : spotStale ? (
                        <span className="hidden items-baseline gap-2 lg:inline-flex" data-quote-stale="true">
                          <span className="font-medium text-[var(--warn)]">
                            <StableText k="quotes.stale" />
                          </span>
                          <PriceAge
                            publishTime={spot?.publishTime ?? null}
                            className="min-w-[4.25rem] shrink-0 text-left text-[10px]"
                          />
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
              <div className="c-yes text-right">
                {yesPrice == null ? (
                  <div className="num text-[17px] font-semibold text-zinc-500">—</div>
                ) : (
                  <>
                    <div className="num text-[17px] font-semibold text-zinc-50">
                      {formatCents(yesPrice)}
                    </div>
                    <div className="mt-0.5 hidden whitespace-nowrap text-[11px] text-zinc-500 lg:block">
                      {formatYesNo(yesPrice)}
                    </div>
                  </>
                )}
              </div>
              <div className="c-ends text-right">
                {live ? (
                  <TickingCountdown
                    expiry={market.expiry}
                    className="whitespace-nowrap text-[15px] text-zinc-100"
                  />
                ) : unsettled && expiredLabel ? (
                  <div className="text-right">
                    <span className="num block whitespace-nowrap text-[13px] font-medium text-[var(--warn)]">
                      {expiredLabel}
                    </span>
                    <span className="num block whitespace-nowrap text-[11px] text-zinc-500">
                      {formatWhen(market.expiry)}
                    </span>
                  </div>
                ) : (
                  <span className="num block whitespace-nowrap text-[13px] text-zinc-400">
                    {formatWhen(market.expiry)}
                  </span>
                )}
              </div>
              <div className="c-pool text-right">
                <div className="num truncate text-[15px] text-zinc-200">
                  {vault === undefined ? "—" : money(vault, market.decimals)}
                </div>
                {live && !isLegacyV1 ? (
                  <div
                    data-testid="market-row-fee"
                    className="num mt-0.5 whitespace-nowrap text-[11px] text-zinc-500"
                  >
                    <StableText
                      k="markets.feeRate"
                      vars={{ pct: (market.feeBps / 100).toFixed(2) }}
                      align="end"
                    />
                  </div>
                ) : null}
              </div>
              <div className="c-status justify-end">
                {isLegacyLive ? (
                  <span data-testid="legacy-market-tag" className="inline-flex">
                    <Chip tone="mute">
                      <StableText k="markets.legacyTag" align="center" />
                    </Chip>
                  </span>
                ) : (
                  <StatusChip market={market} now={now} compact />
                )}
              </div>
              <div className="c-trade text-right">
                {isLegacyLive ? null : (
                  <Link href={href} className="relative z-20">
                    <Button
                      type="button"
                      tone="secondary"
                      className={
                        "h-8 min-w-[5rem] px-3 text-[11px]" +
                        (!isLegacyV1 && kind === "voidable" ? " btn-void" : "")
                      }
                    >
                      <StableText k={actionKey} align="center" />
                    </Button>
                  </Link>
                )}
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}
