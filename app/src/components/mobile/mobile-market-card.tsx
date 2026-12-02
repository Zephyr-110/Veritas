"use client";

import Link from "next/link";
import { ChevronRight } from "lucide-react";
import {
  displayYesPrice,
  formatExpiredAgo,
  formatWhen,
  marketKind,
  money,
  questionTitle,
} from "@/lib/display";
import { formatCents } from "@/lib/format";
import { isQuoteStale } from "@/lib/chainlink";
import { feedByState, formatFeedPrice, thresholdToHuman } from "@/lib/feeds";
import type { MarketView } from "@/lib/markets";
import { useMarketPhaseTime, useVisibleVaults } from "@/hooks/use-markets";
import { useFeeds } from "@/hooks/use-feeds";
import { useNow } from "@/hooks/use-now";
import { useT } from "@/i18n/provider";
import { AssetBadge } from "@/components/asset-badge";
import { TickingCountdown } from "@/components/live";
import { PriceAge } from "@/components/price-age";
import { Chip, StableText, StatusChip, cx } from "@/components/ui";

const EMPTY_MARKETS: MarketView[] = [];

export function MobileMarketList({
  markets,
  useIndexedVault = false,
}: {
  markets: MarketView[];
  useIndexedVault?: boolean;
}) {
  const now = useMarketPhaseTime(markets);
  const clockSec = useNow(1000);
  const effectiveNow = clockSec > 0 ? clockSec : now;
  const nowMs = Date.now();
  const vaultFor = useVisibleVaults(useIndexedVault ? EMPTY_MARKETS : markets);
  const { quotes } = useFeeds();
  const t = useT();

  return (
    <div className="stack-2.5" data-testid="mobile-market-list">
      {markets.map((market) => {
        const vault = useIndexedVault ? market.vault : vaultFor(market);
        const kind = marketKind(market, now);
        const live = kind === "live";
        const yesPrice = displayYesPrice(market);
        const noPrice = yesPrice != null ? Math.max(0, 1 - yesPrice) : null;
        const unsettled = kind === "awaiting" || kind === "voidable";
        const expiredLabel =
          unsettled && effectiveNow > 0 ? formatExpiredAgo(market.expiry, effectiveNow) : null;
        const isLegacyV1 = !(market.startTs && market.startTs > 0);
        const isLegacyLive = isLegacyV1 && live;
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

        const addr = market.address.toBase58();
        const href = `/markets/${addr}`;
        const title = market.title ? questionTitle(market) : t("common.untitled");
        const targetSpec = `${market.feedSymbol} ${market.settleAbove ? "≥" : "<"} ${thresholdToHuman(
          market.threshold,
          market.priceDecimals
        )}`;
        const yesPct = yesPrice != null ? Math.round(yesPrice * 100) : 50;

        return (
          <article key={addr} className="surface p-3.5">
            <Link href={href} className="block">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <AssetBadge feedKey={market.feedKey} symbol={market.feedSymbol} size="sm" />
                  <span className="num truncate text-xs font-medium text-zinc-300">
                    {targetSpec}
                  </span>
                </div>
                <div className="shrink-0">
                  {live ? (
                    <span className="inline-flex items-center gap-1.5 border border-[var(--yes-line)] bg-[var(--yes-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--yes)]">
                      <span className="live-dot h-1.5 w-1.5 rounded-full bg-[var(--yes)]" />
                      <TickingCountdown expiry={market.expiry} className="text-[11px] text-[var(--yes)]" />
                    </span>
                  ) : isLegacyLive ? (
                    <Chip tone="mute">
                      <StableText k="markets.legacyTag" align="center" />
                    </Chip>
                  ) : (
                    <StatusChip market={market} now={now} compact />
                  )}
                </div>
              </div>

              <h3 className="mt-2.5 line-clamp-2 text-[15px] font-semibold leading-snug text-[var(--ink-strong)]">
                {title}
              </h3>

              {spotLine ? (
                <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-zinc-400">
                  <span className="truncate">{spotLine}</span>
                  <PriceAge publishTime={spot?.publishTime ?? null} className="shrink-0 text-[10px]" />
                </div>
              ) : spotStale ? (
                <div className="mt-1.5 flex items-center gap-2 text-[11px] text-[var(--warn)]">
                  <StableText k="quotes.stale" />
                  <PriceAge publishTime={spot?.publishTime ?? null} className="text-[10px]" />
                </div>
              ) : expiredLabel ? (
                <div className="mt-1.5 flex items-center justify-between text-[11px]">
                  <span className="num font-medium text-[var(--warn)]">{expiredLabel}</span>
                  <span className="num text-zinc-500">{formatWhen(market.expiry)}</span>
                </div>
              ) : null}

              {yesPrice != null ? (
                <div className="mt-3 flex h-[3px] w-full overflow-hidden bg-[var(--hair)]">
                  <div style={{ width: `${yesPct}%`, background: "var(--yes)", opacity: 0.85 }} />
                  <div style={{ width: `${100 - yesPct}%`, background: "var(--no)", opacity: 0.75 }} />
                </div>
              ) : null}
            </Link>

            {live && !isLegacyLive && yesPrice != null && noPrice != null ? (
              <div className="mt-2.5 grid grid-cols-2 gap-2">
                <Link
                  href={`${href}?side=yes`}
                  className="flex h-10 items-center justify-between border border-[var(--yes-line)] bg-[var(--yes-soft)] px-3 text-xs font-semibold text-[var(--yes)] active:scale-[0.98]"
                >
                  <span>{t("common.yes")}</span>
                  <span className="num text-[14px]">{formatCents(yesPrice)}</span>
                </Link>
                <Link
                  href={`${href}?side=no`}
                  className="flex h-10 items-center justify-between border border-[var(--no-line)] bg-[var(--no-soft)] px-3 text-xs font-semibold text-[var(--no)] active:scale-[0.98]"
                >
                  <span>{t("common.no")}</span>
                  <span className="num text-[14px]">{formatCents(noPrice)}</span>
                </Link>
              </div>
            ) : null}

            <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--hair)] pt-2 text-[11px] text-zinc-500">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="num truncate text-zinc-300">
                  {vault === undefined ? "—" : money(vault, market.decimals)}
                </span>
                {live && !isLegacyV1 ? (
                  <span className="num truncate">
                    <StableText
                      k="markets.feeRate"
                      vars={{ pct: (market.feeBps / 100).toFixed(2) }}
                    />
                  </span>
                ) : !expiredLabel ? (
                  <span className="num truncate">{formatWhen(market.expiry)}</span>
                ) : null}
              </div>

              {!live ? (
                <Link
                  href={href}
                  className={cx(
                    "inline-flex shrink-0 items-center gap-0.5 text-xs font-medium",
                    !isLegacyV1 && kind === "voidable" ? "void-text" : "text-[var(--ink-strong)]"
                  )}
                >
                  <StableText k={actionKey} align="end" />
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </Link>
              ) : (
                <Link
                  href={href}
                  className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-zinc-300"
                >
                  <StableText k="markets.open" align="end" />
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </Link>
              )}
            </div>
          </article>
        );
      })}
    </div>
  );
}
