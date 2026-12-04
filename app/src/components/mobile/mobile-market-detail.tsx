"use client";

import { useParams, usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { SolanaMobileWalletAdapterWalletName } from "@solana-mobile/wallet-adapter-mobile";
import { ExternalLink, Layers } from "lucide-react";
import { useMarket } from "@/hooks/use-market";
import { useNow } from "@/hooks/use-now";
import { useFeeds } from "@/hooks/use-feeds";
import {
  formatWhen,
  hasBet,
  isMarketVoided,
  marketDurationSec,
  marketKind,
  money,
  questionTitle,
} from "@/lib/display";
import { localizeError } from "@/lib/errors";
import { feedByState, formatFeedPrice, thresholdToHuman } from "@/lib/feeds";
import {
  countdown,
  explorerAccount,
  formatCents,
  formatFixed,
  formatUnix,
  marketIdHex,
  shorten,
} from "@/lib/format";
import { COLLATERAL_SYMBOL, RESOLVE_WINDOW } from "@/lib/constants";
import {
  claimableOf,
  isFinalizedStatus,
  marketPhase,
  pendingValueOf,
  type MarketView,
  type UserPosition,
} from "@/lib/markets";
import { resolveBackTarget, type BackTarget } from "@/lib/nav-history";
import { isQuoteStale } from "@/lib/chainlink";
import { currentMarketFeeBps, pmAmmAccrue } from "@/lib/quote";
import { prefetchLatestBlockhash } from "@/lib/send";
import { chartPair } from "@/lib/chart";
import type { Side } from "@/lib/types";
import { AssetBadge } from "@/components/asset-badge";
import { TradeDesk, type TradeDeskTab } from "@/components/trade-desk";
import { LiquidityCard, PriceChartCard } from "@/components/market-visuals";
import { LpDesk } from "@/components/lp-desk";
import { SettleDesk } from "@/components/settle-desk";
import { FlashNum, LiveCountdown } from "@/components/live";
import { PriceAge } from "@/components/price-age";
import { RulingEvidence } from "@/components/ruling-evidence";
import {
  Button,
  Card,
  CopyMarketLinkButton,
  CopyText,
  DataFreshness,
  Kv,
  SegTabs,
  StableText,
  StateBlock,
  StatusChip,
  cx,
} from "@/components/ui";
import { useGuestSession } from "@/components/guest-session";
import { useSettings, useToasts } from "@/components/providers";
import { useLocale, useT } from "@/i18n/provider";
import { MobileSheet } from "./mobile-sheet";

type Spot = { price: number; publishTime: number | null } | null;
type DetailTab = "overview" | "liquidity" | "position" | "chain";
type ActiveSheet =
  | null
  | { kind: "trade"; desk: "trade" | "lp"; tab: TradeDeskTab; side: Side }
  | { kind: "settle" }
  | { kind: "lpWithdraw" };

function formatPoolSharePct(lpShares: bigint, totalLpShares: bigint): string | null {
  if (lpShares <= 0n || totalLpShares <= 0n) return null;
  const pct = (Number(lpShares) / Number(totalLpShares)) * 100;
  if (!Number.isFinite(pct) || pct <= 0) return null;
  if (pct < 0.01) return "<0.01%";
  return `${pct.toFixed(pct >= 10 ? 1 : 2)}%`;
}

function MobileBackLink({ address }: { address: string }) {
  const pathname = usePathname();
  const router = useRouter();
  const [back, setBack] = useState<BackTarget>({
    href: "/markets",
    labelKey: "market.back",
    canRouterBack: false,
  });

  useEffect(() => {
    setBack(resolveBackTarget(pathname || `/markets/${address}`));
  }, [address, pathname]);

  return (
    <Link
      href={back.href}
      onClick={(e) => {
        if (back.canRouterBack) {
          e.preventDefault();
          router.back();
        }
      }}
      className="inline-flex h-8 items-center text-sm font-medium text-[var(--ink-soft)] active:text-[var(--ink-strong)]"
    >
      <StableText k={back.labelKey} />
    </Link>
  );
}

function MetricCell({
  labelKey,
  children,
  sub,
  valueClassName,
}: {
  labelKey: string;
  children: ReactNode;
  sub?: ReactNode;
  valueClassName?: string;
}) {
  return (
    <div className="min-w-0 px-3 py-2.5">
      <div className="text-[10px] font-semibold uppercase tracking-[0.1em] text-zinc-500">
        <StableText k={labelKey} />
      </div>
      <div
        className={cx(
          "num mt-1 truncate text-[15px] font-semibold text-[var(--ink-strong)]",
          valueClassName
        )}
      >
        {children}
      </div>
      {sub ? <div className="mt-0.5 truncate text-[11px] text-zinc-500">{sub}</div> : null}
    </div>
  );
}

function MobileStatusGrid({
  market,
  now,
  spot,
  staleSpotPublishTime,
  humanThreshold,
  liveYesPrice,
}: {
  market: MarketView;
  now: number;
  spot: Spot;
  staleSpotPublishTime?: number | null;
  humanThreshold: string;
  liveYesPrice: number;
}) {
  const t = useT();
  const kind = marketKind(market, now);
  const phase = marketPhase(market, now);
  const thresholdNum = Number(market.threshold) * 10 ** -market.priceDecimals;

  const relation = (() => {
    if (!spot || !Number.isFinite(thresholdNum) || thresholdNum <= 0) return null;
    const delta = spot.price - thresholdNum;
    const pct = Math.abs((delta / thresholdNum) * 100);
    const absDelta = Math.abs(delta);
    const deltaText =
      absDelta >= 0.01
        ? absDelta.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : formatFeedPrice(absDelta);
    const yesFavored = market.settleAbove ? delta >= 0 : delta < 0;
    const side = yesFavored ? t("common.yes") : t("common.no");
    const dir =
      delta === 0
        ? t("band.atThreshold")
        : delta > 0
          ? t("band.aboveBy", { delta: deltaText, pct: pct.toFixed(2) })
          : t("band.belowBy", { delta: deltaText, pct: pct.toFixed(2) });
    return { dir, side, pct, yesFavored };
  })();

  const alertCls =
    relation && relation.pct < 0.5
      ? relation.yesFavored
        ? "alert-pulse alert-yes"
        : "alert-pulse alert-no"
      : undefined;

  const showLegacyNote =
    market.status === "open" && !(market.startTs != null && market.startTs > 0);
  const noteKey =
    !isFinalizedStatus(market.status) && kind !== "live" ? "band.firstPrintNote" : null;

  return (
    <div className="surface overflow-hidden">
      <div className="grid grid-cols-2 divide-x divide-y divide-[var(--hair)]">
        {isFinalizedStatus(market.status) ? (
          <>
            <MetricCell labelKey="market.winner">
              {isMarketVoided(market) ? (
                <span className="text-zinc-300">
                  <StableText
                    k={market.status === "staleBurn" ? "kind.staleVoid" : "kind.windowVoid"}
                  />
                </span>
              ) : market.winner === "yes" ? (
                <span className="text-[var(--yes)]">{t("common.yes")}</span>
              ) : (
                <span className="text-[var(--no)]">{t("common.no")}</span>
              )}
            </MetricCell>
            <MetricCell labelKey="market.settledPrice">
              {market.settledPublishTime
                ? thresholdToHuman(market.settledPrice, market.priceDecimals)
                : "—"}
            </MetricCell>
            <MetricCell labelKey="market.threshold">{humanThreshold}</MetricCell>
            <MetricCell labelKey="market.settledPublishTime" valueClassName="text-xs font-medium">
              {market.settledPublishTime ? formatUnix(market.settledPublishTime) : "—"}
            </MetricCell>
          </>
        ) : kind === "live" ? (
          <>
            <MetricCell labelKey="band.timeLeft">
              <LiveCountdown
                expiry={market.expiry}
                now={now}
                className="text-[15px] font-semibold text-[var(--ink-strong)]"
              />
            </MetricCell>
            <MetricCell labelKey="markets.colYes">
              <span className="text-[var(--yes)]">{formatCents(liveYesPrice)}</span>
              <span className="mx-1 text-zinc-600">/</span>
              <span className="text-[var(--no)]">{formatCents(1 - liveYesPrice)}</span>
            </MetricCell>
            <MetricCell
              labelKey="market.livePrice"
              sub={
                spot ? (
                  <PriceAge publishTime={spot.publishTime} className="text-[10px]" />
                ) : staleSpotPublishTime !== undefined ? (
                  <PriceAge publishTime={staleSpotPublishTime} className="text-[10px]" />
                ) : undefined
              }
            >
              {spot ? (
                <FlashNum value={spot.price}>{formatFeedPrice(spot.price)}</FlashNum>
              ) : staleSpotPublishTime !== undefined ? (
                <span className="text-xs font-medium text-[var(--warn)]" data-quote-stale="true">
                  <StableText k="quotes.stale" />
                </span>
              ) : (
                <span className="text-zinc-500">
                  <StableText k="band.spotUnavailable" />
                </span>
              )}
            </MetricCell>
            <MetricCell
              labelKey="band.vsThreshold"
              sub={
                relation ? (
                  <StableText k="band.favored" vars={{ side: relation.side }} />
                ) : undefined
              }
              valueClassName={cx("text-[13px]", alertCls)}
            >
              {relation ? (
                relation.dir
              ) : (
                <span className="text-zinc-500">
                  <StableText k="band.spotUnavailable" />
                </span>
              )}
            </MetricCell>
          </>
        ) : (
          <>
            <MetricCell labelKey="band.expiredFor">{countdown(now, market.expiry)}</MetricCell>
            <MetricCell labelKey="market.threshold">{humanThreshold}</MetricCell>
            <MetricCell labelKey="band.voidWindow">
              {phase.afterWindow ? (
                <span className="num-accent">
                  <StableText k="band.voidOpenNow" />
                </span>
              ) : (
                countdown(market.expiry + RESOLVE_WINDOW, now)
              )}
            </MetricCell>
            <MetricCell labelKey="market.settleRule" valueClassName="text-xs font-medium whitespace-normal">
              <StableText
                k={market.settleAbove ? "market.settleAbove" : "market.settleBelow"}
                vars={{ price: humanThreshold }}
                block
              />
            </MetricCell>
          </>
        )}
      </div>

      {showLegacyNote ? (
        <p
          data-testid="legacy-market-note"
          className="border-t border-[var(--warn-line)] bg-[var(--warn-soft)] px-3.5 py-2 text-xs leading-relaxed text-[var(--warn)]"
        >
          <StableText k="market.legacyNote" block />
        </p>
      ) : null}

      {noteKey ? (
        <p className="border-t border-[var(--hair)] bg-[var(--seg-bg)] px-3.5 py-2 text-xs leading-relaxed text-zinc-300">
          <StableText k={noteKey} block />
        </p>
      ) : null}
    </div>
  );
}

function MobileMyPositionBanner({
  market,
  position,
  now,
  canTradeLive,
  onOpenSell,
  onOpenSwap,
  onOpenSettle,
  showClaimShortcut,
}: {
  market: MarketView;
  position: UserPosition;
  now: number;
  canTradeLive: boolean;
  onOpenSell?: (side: Side) => void;
  onOpenSwap?: (targetSide: Side) => void;
  onOpenSettle?: () => void;
  showClaimShortcut: boolean;
}) {
  const hasAny =
    hasBet(position) ||
    position.lpShares > 0n ||
    position.pendingYes > 0n ||
    position.pendingNo > 0n;
  if (!hasAny) return null;

  const hasPmAmm = Boolean(market.lZero && market.lZero > 0n);
  const accrued =
    market.status === "open" && hasPmAmm
      ? pmAmmAccrue(market, now > 0 ? now : market.lastAccrualTs)
      : null;
  const liveYesPrice = accrued ? accrued.yesPrice : market.yesPrice;
  const liveNoPrice = 1 - liveYesPrice;
  const lpPct = formatPoolSharePct(position.lpShares, market.totalLpShares);
  const pendingTotal = pendingValueOf(
    { status: market.status, winner: market.winner, yesPrice: liveYesPrice },
    position
  );
  const defaultSellSide: Side = position.yes > 0n ? "yes" : "no";
  const defaultSwapTargetSide: Side = position.yes > 0n ? "no" : "yes";

  return (
    <div
      data-testid="mobile-position-banner"
      className="surface stack-2 border-[var(--line)] p-3.5"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="section-title">
          <StableText k="market.myPosition" />
        </span>
        <div className="flex items-center gap-2">
          {canTradeLive && hasBet(position) && onOpenSell ? (
            <button
              type="button"
              data-testid="mobile-position-sell-cta"
              onClick={() => onOpenSell(defaultSellSide)}
              className="border border-[var(--line)] bg-[var(--seg-bg)] px-2.5 py-1 text-xs font-medium text-[var(--ink-strong)] active:bg-[var(--seg-thumb)]"
            >
              <StableText k="trade.sell" align="center" />
            </button>
          ) : null}
          {canTradeLive && hasBet(position) && onOpenSwap ? (
            <button
              type="button"
              data-testid="mobile-position-swap-cta"
              onClick={() => onOpenSwap(defaultSwapTargetSide)}
              className="border border-[var(--hair)] bg-[var(--seg-bg)] px-2.5 py-1 text-xs font-medium text-[var(--ink-2)] active:bg-[var(--seg-thumb)]"
            >
              <StableText k="trade.switch" align="center" />
            </button>
          ) : null}
          {showClaimShortcut && onOpenSettle ? (
            <button
              type="button"
              onClick={onOpenSettle}
              className="text-xs font-semibold text-[var(--yes)] underline underline-offset-2"
            >
              <StableText k="settle.collect" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        {position.yes > 0n ? (
          <span className="inline-flex items-center gap-1.5 border border-[var(--yes-line)] bg-[var(--yes-soft)] px-2.5 py-1">
            <span className="font-semibold text-[var(--yes)]">YES</span>
            <span className="num font-medium text-[var(--ink-strong)]">
              {formatFixed(position.yes, market.decimals, 2)}
            </span>
            {market.status === "open" ? (
              <span className="num text-[11px] text-zinc-400">
                (~{((Number(position.yes) / 10 ** market.decimals) * liveYesPrice).toFixed(2)} {COLLATERAL_SYMBOL})
              </span>
            ) : null}
          </span>
        ) : null}
        {position.no > 0n ? (
          <span className="inline-flex items-center gap-1.5 border border-[var(--no-line)] bg-[var(--no-soft)] px-2.5 py-1">
            <span className="font-semibold text-[var(--no)]">NO</span>
            <span className="num font-medium text-[var(--ink-strong)]">
              {formatFixed(position.no, market.decimals, 2)}
            </span>
            {market.status === "open" ? (
              <span className="num text-[11px] text-zinc-400">
                (~{((Number(position.no) / 10 ** market.decimals) * liveNoPrice).toFixed(2)} {COLLATERAL_SYMBOL})
              </span>
            ) : null}
          </span>
        ) : null}
        {position.lpShares > 0n || pendingTotal > 0n ? (
          <span className="inline-flex items-center gap-1.5 border border-[var(--hair)] bg-[var(--seg-bg)] px-2.5 py-1">
            <span className="font-semibold text-zinc-300">LP</span>
            <span className="num font-medium text-[var(--ink-strong)]">
              {formatFixed(position.lpShares, market.decimals, 2)}
            </span>
            {lpPct ? <span className="text-[11px] text-zinc-400">({lpPct})</span> : null}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function MobileContractTab({
  market,
  humanThreshold,
  now,
}: {
  market: MarketView;
  humanThreshold: string;
  now: number;
}) {
  const t = useT();
  const liveFeeBps = currentMarketFeeBps(market, now > 0 ? now : market.lastAccrualTs);
  const feeText = t("trade.feeSingleLeg", { leg: (liveFeeBps / 100).toFixed(2) });
  return (
    <Card className="stack-2.5 p-4 text-sm">
      <Kv k={<StableText k="market.currentFee" />} v={feeText} />
      <Kv
        k={<StableText k="market.yesReserve" />}
        v={`${formatFixed(market.reserveYes, market.decimals, 2)} YES`}
      />
      <Kv
        k={<StableText k="market.noReserve" />}
        v={`${formatFixed(market.reserveNo, market.decimals, 2)} NO`}
      />
      <Kv k={<StableText k="market.depth" />} v={money(market.vault, market.decimals)} />
      <Kv k={<StableText k="market.deadline" />} v={formatWhen(market.expiry)} />
      <Kv k={<StableText k="market.threshold" />} v={humanThreshold} />
      <Kv
        k={<StableText k="market.settleRule" />}
        v={
          <StableText
            k={market.settleAbove ? "market.settleAbove" : "market.settleBelow"}
            vars={{ price: humanThreshold }}
            align="end"
          />
        }
      />
      <p className="border-t border-[var(--hair)] pt-2.5 text-xs leading-relaxed text-zinc-500">
        <StableText k="market.vaultNote" block />
      </p>
    </Card>
  );
}

function MobilePositionTab({
  market,
  position,
  loading,
  error,
  stale,
  onRetry,
  connected,
  spot,
  now,
  canTradeLive,
  onOpenSell,
  onOpenSwap,
}: {
  market: MarketView;
  position: UserPosition;
  loading: boolean;
  error: boolean;
  stale: boolean;
  onRetry?: () => void;
  connected: boolean;
  spot: Spot;
  now: number;
  canTradeLive?: boolean;
  onOpenSell?: (side: Side) => void;
  onOpenSwap?: (targetSide: Side) => void;
}) {
  const empty =
    !hasBet(position) &&
    position.lpShares === 0n &&
    position.pendingYes === 0n &&
    position.pendingNo === 0n;
  const hasPmAmm = Boolean(market.lZero && market.lZero > 0n);
  const accrued =
    market.status === "open" && hasPmAmm
      ? pmAmmAccrue(market, now > 0 ? now : market.lastAccrualTs)
      : null;
  const liveYesPrice = accrued ? accrued.yesPrice : market.yesPrice;
  const liveNoPrice = 1 - liveYesPrice;
  const thresholdNum = Number(market.threshold) * 10 ** -market.priceDecimals;
  const yesFavored =
    spot && Number.isFinite(thresholdNum) && thresholdNum > 0
      ? market.settleAbove
        ? spot.price >= thresholdNum
        : spot.price < thresholdNum
      : null;
  const isLegacyV1 = !(market.startTs != null && market.startTs > 0);
  const isBackfilledVoid = isMarketVoided(market) && market.finishTs <= 0;
  const finalizedClaimable = isLegacyV1 ? 0n : claimableOf(market, position);
  const yesLost = market.status === "resolved" && market.winner === "no";
  const noLost = market.status === "resolved" && market.winner === "yes";
  const lpPct = formatPoolSharePct(position.lpShares, market.totalLpShares);
  const isExpiredOpen = market.status === "open" && now > 0 && now >= market.expiry;

  const estValueOf = (shares: bigint, price: number) => {
    const num = (Number(shares) / 10 ** market.decimals) * price;
    return Number.isFinite(num) ? `~${num.toFixed(2)} ${COLLATERAL_SYMBOL}` : "";
  };

  return (
    <Card className="stack-3 p-4 text-sm">
      {connected && stale ? (
        <div className="flex justify-end">
          <span className="border border-[var(--warn)]/40 px-1.5 py-0.5 text-[10px] font-medium text-[var(--warn)]">
            <StableText k="freshness.cachedTag" />
          </span>
        </div>
      ) : null}

      {!connected ? (
        <p className="text-sm text-zinc-500">
          <StableText k="market.connectToSee" block />
        </p>
      ) : loading ? (
        <p className="text-sm text-zinc-400">
          <StableText k="common.balanceLoading" block />
        </p>
      ) : error && empty ? (
        <div className="flex items-center justify-between gap-2 text-sm text-[var(--warn)]">
          <StableText k="common.balanceError" />
          {onRetry ? (
            <button type="button" onClick={onRetry} className="link-accent text-xs underline">
              <StableText k="common.retry" />
            </button>
          ) : null}
        </div>
      ) : empty ? (
        <p className="text-sm text-zinc-500">
          <StableText k="market.noPosition" block />
        </p>
      ) : (
        <>
          {position.yes > 0n ? (
            <Kv
              k={<StableText k="common.yes" />}
              v={
                <span className="inline-flex flex-wrap items-baseline justify-end gap-1.5">
                  <span className={yesLost ? "text-zinc-500 line-through" : undefined}>
                    {formatFixed(position.yes, market.decimals, 2)}
                  </span>
                  {market.status === "open" ? (
                    <span className="text-xs font-normal text-zinc-400">
                      {estValueOf(position.yes, liveYesPrice)}
                    </span>
                  ) : yesLost ? (
                    <span className="text-xs font-normal text-zinc-500">
                      <StableText k="market.lostZero" />
                    </span>
                  ) : null}
                </span>
              }
            />
          ) : null}
          {position.no > 0n ? (
            <Kv
              k={<StableText k="common.no" />}
              v={
                <span className="inline-flex flex-wrap items-baseline justify-end gap-1.5">
                  <span className={noLost ? "text-zinc-500 line-through" : undefined}>
                    {formatFixed(position.no, market.decimals, 2)}
                  </span>
                  {market.status === "open" ? (
                    <span className="text-xs font-normal text-zinc-400">
                      {estValueOf(position.no, liveNoPrice)}
                    </span>
                  ) : noLost ? (
                    <span className="text-xs font-normal text-zinc-500">
                      <StableText k="market.lostZero" />
                    </span>
                  ) : null}
                </span>
              }
            />
          ) : null}
          {market.status === "open" && spot && yesFavored !== null && hasBet(position) ? (
            <p className="border-t border-[var(--hair)] pt-2 text-xs text-zinc-400">
              <StableText
                k="market.positionSpotLead"
                vars={{ spot: formatFeedPrice(spot.price), side: yesFavored ? "YES" : "NO" }}
                block
              />
            </p>
          ) : null}
          {isExpiredOpen ? (
            <p className="flex items-center gap-2 text-xs text-[var(--warn)]">
              <span className="live-dot h-1.5 w-1.5 rounded-full bg-[var(--warn)]" />
              <StableText k="market.awaitingPoll" />
            </p>
          ) : null}
          {isFinalizedStatus(market.status) && !isLegacyV1 && !isBackfilledVoid && hasBet(position) ? (
            <Kv
              k={<StableText k="market.redeemableLabel" />}
              v={money(finalizedClaimable, market.decimals)}
            />
          ) : null}
          {isFinalizedStatus(market.status) && isLegacyV1 && !isBackfilledVoid ? (
            <p className="border-t border-[var(--hair)] pt-2 text-xs leading-relaxed text-[var(--warn)]">
              <StableText k="market.legacyNote" block />
            </p>
          ) : null}
          {position.lpShares > 0n ? (
            <Kv
              k={<StableText k="lp.yourShares" />}
              v={
                <span className="inline-flex items-baseline gap-1.5">
                  <span>{formatFixed(position.lpShares, market.decimals, 2)}</span>
                  {lpPct ? (
                    <span className="text-xs font-normal text-zinc-400">
                      <StableText k="market.poolShare" vars={{ pct: lpPct }} />
                    </span>
                  ) : null}
                </span>
              }
            />
          ) : null}
          {position.pendingYes > 0n ? (
            <Kv
              k={<StableText k="lp.pendingYes" />}
              v={formatFixed(position.pendingYes, market.decimals, 4)}
            />
          ) : null}
          {position.pendingNo > 0n ? (
            <Kv
              k={<StableText k="lp.pendingNo" />}
              v={formatFixed(position.pendingNo, market.decimals, 4)}
            />
          ) : null}
          {canTradeLive && hasBet(position) && (onOpenSell || onOpenSwap) ? (
            <div className="grid grid-cols-2 gap-2 border-t border-[var(--hair)] pt-2.5">
              {onOpenSell ? (
                <Button
                  type="button"
                  tone="secondary"
                  className="h-9 w-full text-xs"
                  onClick={() => onOpenSell(position.yes > 0n ? "yes" : "no")}
                >
                  <StableText k="trade.sell" align="center" />
                </Button>
              ) : null}
              {onOpenSwap ? (
                <Button
                  type="button"
                  tone="secondary"
                  className="h-9 w-full text-xs"
                  onClick={() => onOpenSwap(position.yes > 0n ? "no" : "yes")}
                >
                  <StableText k="trade.switch" align="center" />
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </Card>
  );
}

function MobileChainTab({ market }: { market: MarketView }) {
  const { settings } = useSettings();
  const rows = [
    {
      kKey: "market.addrMarket",
      v: market.address.toBase58(),
      explorer: explorerAccount(market.address.toBase58(), settings.cluster),
    },
    { kKey: "market.addrQuestionId", v: marketIdHex(market.id), explorer: null },
    {
      kKey: "market.addrCreator",
      v: market.creator.toBase58(),
      explorer: explorerAccount(market.creator.toBase58(), settings.cluster),
    },
    {
      kKey: "market.addrToken",
      v: market.collateralMint.toBase58(),
      explorer: explorerAccount(market.collateralMint.toBase58(), settings.cluster),
    },
    {
      kKey: "market.addrFeed",
      v: market.ocr2State.toBase58(),
      explorer: explorerAccount(market.ocr2State.toBase58(), settings.cluster),
    },
    {
      kKey: "market.addrSnapshot",
      v: market.pdas.snapshot.toBase58(),
      explorer: explorerAccount(market.pdas.snapshot.toBase58(), settings.cluster),
    },
  ];
  return (
    <Card className="stack-2.5 p-4 font-mono text-xs">
      {rows.map((r) => (
        <div key={r.kKey} className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate font-sans text-zinc-400">
            <StableText k={r.kKey} />
          </span>
          <span className="flex shrink-0 items-center gap-1">
            <CopyText value={r.v} label={shorten(r.v, 6, 4)} />
            {r.explorer ? (
              <a
                href={r.explorer}
                target="_blank"
                rel="noreferrer"
                aria-label="Explorer"
                className="p-1 text-zinc-500 active:text-white"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              </a>
            ) : null}
          </span>
        </div>
      ))}
      <div className="border-t border-[var(--hair)] pt-2 font-sans text-[11px] text-zinc-500">
        <StableText k="market.feedNote" block />
      </div>
    </Card>
  );
}

export function MobileMarketDetailPage() {
  const params = useParams<{ address: string }>();
  const address = params.address;
  const {
    market,
    position,
    positionLoading,
    positionFetching,
    positionError,
    positionStale,
    loading,
    refreshing,
    updatedAt,
    isStaleError,
    error,
    reloadPosition,
    reload,
  } = useMarket(address);
  const { connection } = useConnection();
  const { publicKey: realPublicKey, wallet: realWallet } = useWallet();
  const isMwaWallet = realWallet?.adapter?.name === SolanaMobileWalletAdapterWalletName;
  const { effectivePublicKey, isSandbox } = useGuestSession();
  const now = useNow(1000);
  const { quotes, ready } = useFeeds();
  const t = useT();
  useLocale();

  const [detailTab, setDetailTab] = useState<DetailTab>("overview");
  const [sheet, setSheet] = useState<ActiveSheet>(null);
  const deepLinkHandled = useRef("");

  useEffect(() => {
    if (!sheet || !isMwaWallet || !realPublicKey) return;
    void prefetchLatestBlockhash(connection);
  }, [connection, isMwaWallet, realPublicKey, sheet]);
  const { toasts = [] } = useToasts();
  const seenOkToastIdsRef = useRef<Set<number> | null>(null);

  const marketKey = market?.address.toBase58() ?? "";

  useEffect(() => {
    if (seenOkToastIdsRef.current === null) {
      seenOkToastIdsRef.current = new Set(
        toasts.filter((item) => item.kind === "ok").map((item) => item.id)
      );
      return;
    }
    const seen = seenOkToastIdsRef.current;
    let confirmedForMarket = false;
    for (const item of toasts) {
      if (item.kind !== "ok") continue;
      if (!seen.has(item.id)) {
        seen.add(item.id);
        if (marketKey && item.marketAddress === marketKey) {
          confirmedForMarket = true;
        }
      }
    }
    if (confirmedForMarket) {
      setSheet((current) => (current ? null : current));
    }
  }, [toasts, marketKey]);

  useEffect(() => {
    if (!market || deepLinkHandled.current === marketKey) return;
    deepLinkHandled.current = marketKey;
    const isLiveNow = marketKind(market, now) === "live";
    const isLegacy = !(market.startTs != null && market.startTs > 0);
    if (typeof window === "undefined") return;
    const search = new URLSearchParams(window.location.search);
    const sideParam = search.get("side");
    const tabParam = search.get("tab");
    const initialTab: TradeDeskTab =
      tabParam === "sell" || tabParam === "swap" ? tabParam : "bet";
    const hash = window.location.hash;
    if (
      isLiveNow &&
      !isLegacy &&
      (sideParam === "yes" || sideParam === "no" || tabParam === "sell" || tabParam === "swap")
    ) {
      setSheet({
        kind: "trade",
        desk: "trade",
        tab: initialTab,
        side: sideParam === "no" ? "no" : "yes",
      });
    } else if (hash === "#settle-claim") {
      setSheet({ kind: "settle" });
    } else if (hash === "#lp-withdraw") {
      setSheet({ kind: "lpWithdraw" });
    }
  }, [market, marketKey, now]);

  if (loading && !market) {
    return (
      <div className="stack-4">
        <div className="sk h-5 w-24" />
        <div className="sk h-8 w-5/6" />
        <div className="surface grid grid-cols-2 gap-3 p-3.5">
          <div className="sk h-10 w-full" />
          <div className="sk h-10 w-full" />
          <div className="sk h-10 w-full" />
          <div className="sk h-10 w-full" />
        </div>
        <div className="surface p-4">
          <div className="sk aspect-[720/240] w-full" />
        </div>
      </div>
    );
  }

  if (error && !market) {
    return (
      <StateBlock
        kind="error"
        title={localizeError(error)}
        action={
          <div className="stack-2 w-full">
            <Button type="button" tone="secondary" className="w-full" onClick={() => void reload()}>
              <StableText k="common.tryAgain" align="center" />
            </Button>
            <Link href="/markets" className="link-accent text-center text-sm">
              <StableText k="market.backToMarkets" />
            </Link>
          </div>
        }
      />
    );
  }

  if (!market) {
    return (
      <StateBlock
        kind="error"
        title={<StableText k="market.notFound" />}
        action={
          <Link href="/markets" className="link-accent text-sm">
            <StableText k="market.backToMarkets" />
          </Link>
        }
      />
    );
  }

  const nowMs = Date.now();
  const kind = marketKind(market, now);
  const live = kind === "live";
  const phase = marketPhase(market, now);
  const isLegacyV1 = !(market.startTs != null && market.startTs > 0);
  const isBackfilledVoid = isMarketVoided(market) && market.finishTs <= 0;
  const hasPosition =
    hasBet(position) ||
    position.lpShares > 0n ||
    position.pendingYes > 0n ||
    position.pendingNo > 0n;
  const mergeable = position.yes < position.no ? position.yes : position.no;
  const canMergeLive = !isLegacyV1 && market.status === "open" && mergeable > 0n;
  const claimableAtoms = isLegacyV1 || isBackfilledVoid ? 0n : claimableOf(market, position);
  const canResolveOrVoid = market.status === "open" && phase.expired && !isLegacyV1;
  const canWithdrawFinalizedLp =
    !live &&
    isFinalizedStatus(market.status) &&
    !isLegacyV1 &&
    !isBackfilledVoid &&
    !(isSandbox && position.lpShares === 0n && position.pendingYes === 0n && position.pendingNo === 0n);

  const hasPmAmm = Boolean(market.lZero && market.lZero > 0n);
  const accrued =
    market.status === "open" && hasPmAmm
      ? pmAmmAccrue(market, now > 0 ? now : market.lastAccrualTs)
      : null;
  const liveYesPrice = accrued ? accrued.yesPrice : market.yesPrice;
  const liveNoPrice = Math.max(0, 1 - liveYesPrice);

  const preset = feedByState(market.ocr2State);
  const feedKey = preset?.key;
  const quote = feedKey ? quotes[feedKey] : undefined;
  const quoteAvailable = Boolean(ready && quote?.available && quote?.price != null);
  const quoteStale = quoteAvailable && isQuoteStale(quote, nowMs);
  const spot: Spot =
    quoteAvailable && !quoteStale
      ? { price: quote!.price as number, publishTime: quote!.publishTime }
      : null;
  const staleSpotPublishTime = quoteStale ? (quote?.publishTime ?? null) : undefined;
  const humanThreshold = thresholdToHuman(market.threshold, market.priceDecimals);
  const pair = chartPair(feedKey);

  const tabOptions: Array<{ value: DetailTab; label: ReactNode }> = live
    ? [
        { value: "overview", label: <StableText k="mobile.detailTabOverview" align="center" /> },
        { value: "liquidity", label: <StableText k="mobile.detailTabLiquidity" align="center" /> },
        { value: "position", label: <StableText k="mobile.detailTabPosition" align="center" /> },
        { value: "chain", label: <StableText k="mobile.detailTabChain" align="center" /> },
      ]
    : [
        { value: "overview", label: <StableText k="mobile.detailTabOverview" align="center" /> },
        { value: "position", label: <StableText k="mobile.detailTabPosition" align="center" /> },
        { value: "chain", label: <StableText k="mobile.detailTabChain" align="center" /> },
      ];

  const effectiveTab: DetailTab = !live && detailTab === "liquidity" ? "overview" : detailTab;

  return (
    <div className="stack-4 fade-in" data-testid="mobile-market-detail">
      {/* Compact back & freshness row */}
      <div className="flex items-center justify-between gap-2">
        <MobileBackLink address={address} />
        <DataFreshness
          updatedAt={updatedAt}
          refreshing={refreshing}
          staleError={isStaleError}
          onRefresh={() => void reload()}
        />
      </div>

      {/* Market identity & title */}
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <AssetBadge feedKey={market.feedKey} symbol={market.feedSymbol} size="sm" />
          <StatusChip market={market} now={now} compact />
          <span className="num text-xs text-zinc-400">{market.feedSymbol}</span>
          <CopyMarketLinkButton
            address={market.address.toBase58()}
            compact
            className="ml-auto"
          />
        </div>
        <h1 className="m-title mt-2">
          {market.title ? questionTitle(market) : t("common.untitled")}
        </h1>
      </div>

      {/* 2x2 Status Metrics */}
      <MobileStatusGrid
        market={market}
        now={now}
        spot={spot}
        staleSpotPublishTime={staleSpotPublishTime}
        humanThreshold={humanThreshold}
        liveYesPrice={liveYesPrice}
      />

      {/* User's compact position summary if any */}
      {effectivePublicKey ? (
        <MobileMyPositionBanner
          market={market}
          position={position}
          now={now}
          canTradeLive={live && !isLegacyV1}
          onOpenSell={(side) => setSheet({ kind: "trade", desk: "trade", tab: "sell", side })}
          onOpenSwap={(targetSide) =>
            setSheet({ kind: "trade", desk: "trade", tab: "swap", side: targetSide })
          }
          showClaimShortcut={claimableAtoms > 0n || canMergeLive}
          onOpenSettle={() => setSheet({ kind: "settle" })}
        />
      ) : null}

      {/* Price Chart */}
      {pair ? (
        <PriceChartCard
          pair={pair}
          symbol={market.feedSymbol}
          expiry={market.expiry}
          durationSec={marketDurationSec(market)}
          thresholdValue={Number(market.threshold) * 10 ** -market.priceDecimals}
          thresholdLabel={humanThreshold}
          settleAbove={market.settleAbove}
        />
      ) : null}

      {/* Settlement Evidence (resolved) */}
      {market.status === "resolved" ? <RulingEvidence market={market} /> : null}

      {/* Inline settlement / legacy alerts for non-live markets */}
      {!live && isFinalizedStatus(market.status) && isLegacyV1 && !isBackfilledVoid && hasPosition ? (
        <Card className="stack-2 p-4" data-testid="legacy-claim-disabled">
          <div className="section-title">
            <StableText k="settle.collect" />
          </div>
          <p className="text-sm leading-relaxed text-[var(--warn)]">
            <StableText k="market.legacyNote" block />
          </p>
        </Card>
      ) : null}

      {!live ? (
        <SettleDesk
          market={market}
          position={position}
          positionFetching={positionFetching}
          onRefreshPosition={() => void reloadPosition?.()}
        />
      ) : null}

      {/* Segmented Detail Tabs — replaces long stacked desktop cards */}
      <div className="stack-3">
        <SegTabs value={effectiveTab} onChange={setDetailTab} options={tabOptions} />

        {effectiveTab === "overview" ? (
          <MobileContractTab market={market} humanThreshold={humanThreshold} now={now} />
        ) : effectiveTab === "liquidity" && live ? (
          <LiquidityCard market={market} />
        ) : effectiveTab === "position" ? (
          <MobilePositionTab
            market={market}
            position={position}
            loading={positionLoading}
            error={positionError}
            stale={positionStale}
            onRetry={() => void reloadPosition?.()}
            connected={!!effectivePublicKey}
            spot={spot}
            now={now}
            canTradeLive={live && !isLegacyV1}
            onOpenSell={(side) => setSheet({ kind: "trade", desk: "trade", tab: "sell", side })}
            onOpenSwap={(targetSide) =>
              setSheet({ kind: "trade", desk: "trade", tab: "swap", side: targetSide })
            }
          />
        ) : (
          <MobileChainTab market={market} />
        )}
      </div>

      {/* Fixed Sticky Bottom Trade / Action Bar */}
      <div
        data-testid="mobile-detail-action-bar"
        className="m-action-bar fixed inset-x-0 bottom-0 z-40 border-t border-[var(--line)] px-3.5 pt-2.5"
      >
        {live && !isLegacyV1 ? (
          <div className="grid grid-cols-[1fr_1fr_auto] gap-2">
            <button
              type="button"
              data-testid="mobile-buy-yes-cta"
              onClick={() => setSheet({ kind: "trade", desk: "trade", tab: "bet", side: "yes" })}
              className="flex h-11 items-center justify-between border border-[var(--yes-line)] bg-[var(--yes-soft)] px-3 text-sm font-semibold text-[var(--yes)] active:scale-[0.98]"
            >
              <span>{t("mobile.buyYesShort")}</span>
              <span className="num">{formatCents(liveYesPrice)}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-buy-no-cta"
              onClick={() => setSheet({ kind: "trade", desk: "trade", tab: "bet", side: "no" })}
              className="flex h-11 items-center justify-between border border-[var(--no-line)] bg-[var(--no-soft)] px-3 text-sm font-semibold text-[var(--no)] active:scale-[0.98]"
            >
              <span>{t("mobile.buyNoShort")}</span>
              <span className="num">{formatCents(liveNoPrice)}</span>
            </button>
            <button
              type="button"
              data-testid="mobile-lp-cta"
              onClick={() => setSheet({ kind: "trade", desk: "lp", tab: "bet", side: "yes" })}
              className="inline-flex h-11 items-center justify-center gap-1.5 border border-[var(--line)] bg-[var(--seg-bg)] px-3 text-xs font-medium text-[var(--ink-strong)] active:scale-[0.98]"
            >
              <Layers className="h-3.5 w-3.5" aria-hidden />
              <span>{t("mobile.lpShort")}</span>
            </button>
          </div>
        ) : claimableAtoms > 0n || canResolveOrVoid ? (
          <div className={cx("grid gap-2", canWithdrawFinalizedLp ? "grid-cols-2" : "grid-cols-1")}>
            <Button
              type="button"
              tone={
                claimableAtoms > 0n && market.status === "resolved"
                  ? market.winner === "yes"
                    ? "yes"
                    : "no"
                  : "primary"
              }
              className="h-11 w-full"
              onClick={() => setSheet({ kind: "settle" })}
            >
              {claimableAtoms > 0n ? (
                <StableText
                  k="settle.collectAmount"
                  vars={{ amount: money(claimableAtoms, market.decimals) }}
                  align="center"
                />
              ) : (
                <StableText k="mobile.actionSettle" align="center" />
              )}
            </Button>
            {canWithdrawFinalizedLp ? (
              <Button
                type="button"
                tone="secondary"
                className="h-11 w-full"
                onClick={() => setSheet({ kind: "lpWithdraw" })}
              >
                <StableText k="mobile.actionWithdrawLp" align="center" />
              </Button>
            ) : null}
          </div>
        ) : canWithdrawFinalizedLp ? (
          <div className="grid grid-cols-2 gap-2">
            <Button
              type="button"
              tone="primary"
              className="h-11 w-full"
              onClick={() => setSheet({ kind: "lpWithdraw" })}
            >
              <StableText k="mobile.actionWithdrawLp" align="center" />
            </Button>
            <Link href="/markets" className="block">
              <Button type="button" tone="secondary" className="h-11 w-full">
                <StableText k="mobile.actionBackMarkets" align="center" />
              </Button>
            </Link>
          </div>
        ) : (
          <Link href="/markets" className="block">
            <Button type="button" tone="secondary" className="h-11 w-full">
              <StableText k="mobile.actionBackMarkets" align="center" />
            </Button>
          </Link>
        )}
      </div>

      {/* Bottom Sheet: Trade & LP (Live markets) */}
      <MobileSheet
        open={sheet?.kind === "trade"}
        onClose={() => setSheet(null)}
        testId="mobile-trade-sheet"
        title={
          <StableText
            k={sheet?.kind === "trade" && sheet.desk === "lp" ? "desk.liquidity" : "desk.trade"}
          />
        }
        headerRight={
          sheet?.kind === "trade" ? (
            <div
              role="group"
              aria-label={t("mobile.tradeSheetTitle")}
              className="inline-grid h-8 grid-cols-2 items-stretch border border-[var(--hair)] bg-[var(--seg-bg)]"
            >
              <button
                type="button"
                data-testid="mobile-sheet-desk-trade"
                onClick={() =>
                  setSheet((prev) =>
                    prev && prev.kind === "trade" ? { ...prev, desk: "trade" } : prev
                  )
                }
                className={cx(
                  "px-2.5 text-xs font-medium transition-colors",
                  sheet.desk === "trade"
                    ? "bg-[var(--seg-thumb)] text-[var(--ink-strong)]"
                    : "text-[var(--ink-3)]"
                )}
              >
                <StableText k="desk.trade" align="center" />
              </button>
              <button
                type="button"
                data-testid="mobile-sheet-desk-lp"
                onClick={() =>
                  setSheet((prev) =>
                    prev && prev.kind === "trade" ? { ...prev, desk: "lp" } : prev
                  )
                }
                className={cx(
                  "px-2.5 text-xs font-medium transition-colors",
                  sheet.desk === "lp"
                    ? "bg-[var(--seg-thumb)] text-[var(--ink-strong)]"
                    : "text-[var(--ink-3)]"
                )}
              >
                <StableText k="desk.liquidity" align="center" />
              </button>
            </div>
          ) : undefined
        }
      >
        {sheet?.kind === "trade" ? (
          sheet.desk === "trade" ? (
            <TradeDesk
              market={market}
              position={position}
              positionLoading={positionLoading}
              positionError={positionError}
              positionStale={positionStale}
              onRetryPosition={() => void reloadPosition?.()}
              initialTab={sheet.tab}
              onTabChange={(nextTab) =>
                setSheet((prev) =>
                  prev && prev.kind === "trade" ? { ...prev, tab: nextTab } : prev
                )
              }
              initialSide={sheet.side}
              frameless
            />
          ) : (
            <LpDesk
              market={market}
              position={position}
              positionLoading={positionLoading}
              positionError={positionError}
              onRetryPosition={() => void reloadPosition?.()}
              frameless
            />
          )
        ) : null}
      </MobileSheet>

      {/* Bottom Sheet: Settle / Merge / Redeem */}
      <MobileSheet
        open={sheet?.kind === "settle"}
        onClose={() => setSheet(null)}
        testId="mobile-settle-sheet"
        title={<StableText k="mobile.settleSheetTitle" />}
      >
        <SettleDesk
          market={market}
          position={position}
          positionFetching={positionFetching}
          onRefreshPosition={() => void reloadPosition?.()}
        />
      </MobileSheet>

      {/* Bottom Sheet: Finalized LP Withdraw */}
      <MobileSheet
        open={sheet?.kind === "lpWithdraw"}
        onClose={() => setSheet(null)}
        testId="mobile-lp-withdraw-sheet"
        title={<StableText k="lp.finalizedTitle" />}
      >
        <LpDesk
          market={market}
          position={position}
          positionLoading={positionLoading}
          positionError={positionError}
          onRetryPosition={() => void reloadPosition?.()}
          withdrawOnly
          frameless
        />
      </MobileSheet>
    </div>
  );
}
