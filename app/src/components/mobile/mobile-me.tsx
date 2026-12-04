"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useConnection } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ChevronRight, ExternalLink, Eye, EyeOff } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useFeeds } from "@/hooks/use-feeds";
import {
  useMarketPhaseTime,
  useWalletPositionsGrouped,
  type DeserializedPositionGroupPage,
  type DeserializedPositionRow,
} from "@/hooks/use-markets";
import { useProgram } from "@/hooks/use-program";
import { useWalletBalance } from "@/hooks/use-wallet-balance";
import { maskAmount, useBalanceVisibility } from "@/hooks/use-balance-visibility";
import { subscribeAccountsWithFallback, type SyncMode } from "@/lib/account-sync";
import { isQuoteStale } from "@/lib/chainlink";
import type { PositionGroupKey } from "@/lib/market-dto";
import {
  claimableOf,
  isFinalizedStatus,
  isVoidedStatus,
  pendingValueOf,
  type MarketView,
  type UserPosition,
} from "@/lib/markets";
import { fetchRedemptions } from "@/lib/history";
import { localizeError } from "@/lib/errors";
import { explorerAccount, explorerTx, formatFixed, formatUnix, shorten, toUi } from "@/lib/format";
import { kindLabel, marketKind, money, questionTitle, timeCopy } from "@/lib/display";
import { feedByState } from "@/lib/feeds";
import { parsePubkey } from "@/lib/program";
import { pmAmmAccrue } from "@/lib/quote";
import { ataOf } from "@/lib/tokens";
import { COLLATERAL_SYMBOL } from "@/lib/constants";
import { useSettings } from "@/components/providers";
import { useGuestSession, type SandboxBalance } from "@/components/guest-session";
import {
  Button,
  CopyText,
  DataFreshness,
  StableText,
  StateBlock,
  cx,
  openFaucetMenu,
  openWalletModal,
} from "@/components/ui";
import { TickingCountdown } from "@/components/live";
import { useT } from "@/i18n/provider";

type Row = DeserializedPositionRow;
type PortfolioTab = "open" | "claimable" | "settled" | "lpPending" | "history";

const GROUP_PAGE_SIZE = 10;

const DEFAULT_GROUP_PAGES: Record<PositionGroupKey, number> = {
  open: 1,
  claimable: 1,
  settled: 1,
  lpPending: 1,
};

function formatPoolSharePct(lpShares: bigint, totalLpShares: bigint): string | null {
  if (lpShares <= 0n || totalLpShares <= 0n) return null;
  const pct = (Number(lpShares) / Number(totalLpShares)) * 100;
  if (!Number.isFinite(pct) || pct <= 0) return null;
  if (pct < 0.01) return "<0.01%";
  return `${pct.toFixed(pct >= 10 ? 1 : 2)}%`;
}

function livePricesOf(market: MarketView, now: number): { yesPrice: number; noPrice: number } {
  const hasPmAmm = Boolean(market.lZero && market.lZero > 0n);
  const accrued =
    market.status === "open" && hasPmAmm
      ? pmAmmAccrue(market, now > 0 ? now : market.lastAccrualTs)
      : null;
  const yesPrice = accrued ? accrued.yesPrice : market.yesPrice;
  return { yesPrice, noPrice: 1 - yesPrice };
}

function rowEstimateUsdt(market: MarketView, position: UserPosition, now: number): number {
  if (market.status !== "open") return 0;
  const { yesPrice, noPrice } = livePricesOf(market, now);
  const scale = 10 ** market.decimals;
  const val = (Number(position.yes) / scale) * yesPrice + (Number(position.no) / scale) * noPrice;
  return Number.isFinite(val) ? val : 0;
}

function MobilePagination({
  page,
  totalPages,
  onPageChange,
}: {
  page: number;
  totalPages: number;
  onPageChange: (next: number) => void;
}) {
  if (totalPages <= 1) return null;
  return (
    <div className="surface flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
      <button
        type="button"
        disabled={page <= 1}
        onClick={() => onPageChange(Math.max(1, page - 1))}
        className="h-9 border border-[var(--hair)] px-3 text-xs text-zinc-200 disabled:opacity-40"
      >
        <StableText k="me.pagePrev" align="center" />
      </button>
      <span className="num text-zinc-400">
        <StableText k="me.pageIndicator" vars={{ page, total: totalPages }} />
      </span>
      <button
        type="button"
        disabled={page >= totalPages}
        onClick={() => onPageChange(Math.min(totalPages, page + 1))}
        className="h-9 border border-[var(--hair)] px-3 text-xs text-zinc-200 disabled:opacity-40"
      >
        <StableText k="me.pageNext" align="center" />
      </button>
    </div>
  );
}

export function MobileMePage() {
  const {
    effectivePublicKey,
    isSandbox,
    hasSavedKey,
    storageAvailable,
    entering,
    locked,
    lastError,
    balanceStale,
    balanceUpdatedAt,
    enterSandbox,
  } = useGuestSession();
  const { connection } = useConnection();
  const program = useProgram();
  const { settings } = useSettings();
  const t = useT();
  const queryClient = useQueryClient();
  const walletBalance = useWalletBalance();
  const { hidden: hideBalances, toggle: toggleBalances } = useBalanceVisibility();
  const { quotes, ready: quotesReady } = useFeeds();
  const [syncMode, setSyncMode] = useState<SyncMode>("live");
  const [groupPages, setGroupPages] = useState<Record<PositionGroupKey, number>>(DEFAULT_GROUP_PAGES);
  const [historyPage, setHistoryPage] = useState(1);
  const [activeTab, setActiveTab] = useState<PortfolioTab>("open");
  const tabAutoSelected = useRef(false);

  const programId = program?.programId.toBase58() ?? "";
  const wallet = effectivePublicKey?.toBase58() ?? "";

  useEffect(() => {
    setGroupPages(DEFAULT_GROUP_PAGES);
    setHistoryPage(1);
    tabAutoSelected.current = false;
  }, [wallet, programId]);

  const setGroupPage = (key: PositionGroupKey, next: number) => {
    setGroupPages((prev) => (prev[key] === next ? prev : { ...prev, [key]: next }));
  };

  const positionsQuery = useWalletPositionsGrouped({
    wallet,
    programId,
    pageSize: GROUP_PAGE_SIZE,
    pages: groupPages,
    enabled: Boolean(program && effectivePublicKey),
  });

  const groups = positionsQuery.groups;
  const rows: Row[] = positionsQuery.allRows;
  const summary = positionsQuery.summary;
  const hasAnyPosition =
    groups.open.total > 0 ||
    groups.claimable.total > 0 ||
    groups.settled.total > 0 ||
    groups.lpPending.total > 0;
  const phaseMarkets = useMemo(() => rows.map((r) => r.market), [rows]);
  const now = useMarketPhaseTime(phaseMarkets);

  useEffect(() => {
    if (!isSandbox || !wallet || !rows.length) return;
    const match = rows.find(
      (r) => r.market.collateralMint.toBase58() === settings.collateralMint.trim()
    );
    if (!match) return;
    const balKey = ["sandbox-balance", connection.rpcEndpoint, settings.collateralMint, wallet];
    queryClient.setQueryData<SandboxBalance>(balKey, (prev) =>
      prev && prev.usdtAtoms !== match.position.collateral
        ? { ...prev, usdtAtoms: match.position.collateral }
        : prev
    );
  }, [connection.rpcEndpoint, isSandbox, queryClient, rows, settings.collateralMint, wallet]);

  const redemptionsQuery = useQuery({
    queryKey: ["redemptions", connection.rpcEndpoint, programId, wallet],
    queryFn: () => fetchRedemptions(connection, effectivePublicKey!, program!.programId),
    enabled: Boolean(program && effectivePublicKey),
  });

  const posRefetchRef = useRef(positionsQuery.reload);
  posRefetchRef.current = positionsQuery.reload;
  const redRefetchRef = useRef(redemptionsQuery.refetch);
  redRefetchRef.current = redemptionsQuery.refetch;
  const balRefetchRef = useRef(walletBalance.refetch);
  balRefetchRef.current = walletBalance.refetch;
  const hasProgram = Boolean(program);
  const collateralTp =
    rows.find((r) => r.market.collateralMint.toBase58() === settings.collateralMint.trim())?.market
      .tokenProgram ?? TOKEN_PROGRAM_ID;
  const tpAddr = collateralTp.toBase58();

  useEffect(() => {
    if (!wallet || !hasProgram) {
      setSyncMode("live");
      return;
    }
    const ownerPk = new PublicKey(wallet);
    const mintPk = parsePubkey(settings.collateralMint);
    const accounts: PublicKey[] = [ownerPk];
    if (mintPk) {
      try {
        accounts.push(ataOf(mintPk, ownerPk, new PublicKey(tpAddr)));
      } catch {
        // jsdom Buffer polyfill guard
      }
    }
    return subscribeAccountsWithFallback({
      connection,
      accounts,
      onRefresh: async () => {
        await posRefetchRef.current(true);
        await redRefetchRef.current({ throwOnError: true });
        await balRefetchRef.current();
      },
      onModeChange: setSyncMode,
    });
  }, [connection, hasProgram, settings.collateralMint, tpAddr, wallet]);

  const redemptions = redemptionsQuery.data ?? [];

  useEffect(() => {
    if (tabAutoSelected.current || positionsQuery.loading) return;
    if (groups.claimable.total > 0) {
      setActiveTab("claimable");
      tabAutoSelected.current = true;
    } else if (groups.open.total > 0) {
      setActiveTab("open");
      tabAutoSelected.current = true;
    } else if (groups.lpPending.total > 0) {
      setActiveTab("lpPending");
      tabAutoSelected.current = true;
    } else if (groups.settled.total > 0) {
      setActiveTab("settled");
      tabAutoSelected.current = true;
    }
  }, [
    groups.claimable.total,
    groups.lpPending.total,
    groups.open.total,
    groups.settled.total,
    positionsQuery.loading,
  ]);

  const busy = (Boolean(effectivePublicKey) && positionsQuery.loading) || redemptionsQuery.isPending;

  const openPositionEstUsdt = useMemo(() => {
    if (groups.open.total > groups.open.rows.length && summary.sumOpenEst != null) {
      return summary.sumOpenEst;
    }
    return groups.open.rows.reduce(
      (acc, { market, position }) => acc + rowEstimateUsdt(market, position, now),
      0
    );
  }, [groups.open.rows, groups.open.total, now, summary.sumOpenEst]);

  if (!effectivePublicKey) {
    return (
      <div className="stack-5 fade-in" data-testid="mobile-me-disconnected">
        <h1 className="m-title">
          <StableText k="me.title" />
        </h1>

        <div className="surface stack-4 p-4">
          <div className="stack-1">
            <div className="text-base font-semibold text-[var(--ink-strong)]">
              <StableText k="state.connectWallet" />
            </div>
            <p className="text-xs leading-relaxed text-zinc-400">
              <StableText k="me.connect" block />
            </p>
          </div>
          <div className="stack-2">
            <Button type="button" className="h-11 w-full" onClick={() => openWalletModal()}>
              <StableText k="wallet.connect" align="center" />
            </Button>
            <Button
              type="button"
              tone="secondary"
              className="h-11 w-full"
              busy={entering}
              disabled={locked}
              onClick={() => void enterSandbox()}
            >
              <StableText
                k={hasSavedKey ? "sandbox.resumeAction" : "sandbox.enterAction"}
                align="center"
              />
            </Button>
          </div>
          {lastError ? (
            <p
              role="alert"
              className="border border-[var(--no)]/45 bg-[var(--no-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--no)]"
            >
              {lastError}
            </p>
          ) : null}
        </div>

        <section className="stack-2.5">
          <h2 className="section-title">
            <StableText k="help.quickTitle" />
          </h2>
          <div className="surface divide-y divide-[var(--hair)]">
            <div className="flex items-start gap-3 p-3.5">
              <span className="num inline-flex h-6 w-6 shrink-0 items-center justify-center border border-[var(--line)] bg-[var(--seg-bg)] text-[11px] font-semibold text-white">
                01
              </span>
              <div className="stack-1">
                <div className="text-sm font-medium text-white">{t("help.q1Title")}</div>
                <p className="text-xs leading-relaxed text-zinc-400">{t("help.q1")}</p>
              </div>
            </div>
            <div className="flex items-start gap-3 p-3.5">
              <span className="num inline-flex h-6 w-6 shrink-0 items-center justify-center border border-[var(--line)] bg-[var(--seg-bg)] text-[11px] font-semibold text-white">
                02
              </span>
              <div className="stack-1">
                <div className="text-sm font-medium text-white">{t("help.q2Title")}</div>
                <p className="text-xs leading-relaxed text-zinc-400">{t("help.q2")}</p>
                <button
                  type="button"
                  onClick={() => openFaucetMenu()}
                  className="link-accent self-start pt-0.5 text-left text-xs"
                >
                  <StableText k="me.claimOnHelp" />
                </button>
              </div>
            </div>
            <div className="flex items-start gap-3 p-3.5">
              <span className="num inline-flex h-6 w-6 shrink-0 items-center justify-center border border-[var(--line)] bg-[var(--seg-bg)] text-[11px] font-semibold text-white">
                03
              </span>
              <div className="stack-1">
                <div className="text-sm font-medium text-white">{t("help.q3Title")}</div>
                <p className="text-xs leading-relaxed text-zinc-400">{t("help.q3")}</p>
                <Link href="/markets" className="link-accent self-start pt-0.5 text-xs">
                  <StableText k="me.emptyCta" />
                </Link>
              </div>
            </div>
          </div>
        </section>
      </div>
    );
  }

  if (positionsQuery.error && !hasAnyPosition) {
    return (
      <StateBlock
        kind="error"
        title={t("markets.loadError", { error: localizeError(positionsQuery.error) })}
        action={
          <Button
            type="button"
            tone="secondary"
            className="w-full"
            onClick={() => void positionsQuery.reload(true)}
          >
            <StableText k="common.tryAgain" align="center" />
          </Button>
        }
      />
    );
  }

  if ((busy && !hasAnyPosition) || positionsQuery.awaitingPostTxSync) {
    return (
      <div className="stack-4">
        <div className="sk h-7 w-28" />
        <div className="surface stack-3 p-4">
          <div className="sk h-8 w-36" />
          <div className="grid grid-cols-2 gap-3">
            <div className="sk h-10 w-full" />
            <div className="sk h-10 w-full" />
            <div className="sk h-10 w-full" />
            <div className="sk h-10 w-full" />
          </div>
        </div>
        <div className="surface stack-3 p-4">
          <div className="sk h-5 w-4/5" />
          <div className="sk h-10 w-full" />
        </div>
      </div>
    );
  }

  const claimCount = summary.claimCount;
  const claimTotal = summary.claimTotal;
  const lpUnclaimed = summary.lpUnclaimed;
  const explorerAccountHref = explorerAccount(wallet, settings.cluster);

  const availableUsdt = walletBalance.data
    ? Number(walletBalance.data.usdtAtoms) / 10 ** walletBalance.data.usdtDecimals
    : null;
  const totalUsdt =
    availableUsdt != null
      ? availableUsdt + claimTotal + summary.sumPending + openPositionEstUsdt
      : null;
  const nowMs = Date.now();

  const tabs: Array<{ id: PortfolioTab; labelKey: string; count: number }> = [
    { id: "open", labelKey: "mobile.meTabOpen", count: groups.open.total },
    { id: "claimable", labelKey: "mobile.meTabClaimable", count: groups.claimable.total },
    { id: "settled", labelKey: "mobile.meTabSettled", count: groups.settled.total },
    { id: "lpPending", labelKey: "mobile.meTabLp", count: groups.lpPending.total },
    { id: "history", labelKey: "mobile.meTabHistory", count: redemptions.length },
  ];

  const renderBetGroup = (
    groupKey: "open" | "claimable" | "settled",
    data: DeserializedPositionGroupPage
  ) => {
    if (data.total === 0) {
      return (
        <StateBlock
          kind="empty"
          title={<StableText k="me.emptyPositions" />}
          action={
            <Link href="/markets" className="w-full">
              <Button type="button" className="w-full">
                <StableText k="me.emptyCta" align="center" />
              </Button>
            </Link>
          }
        />
      );
    }

    return (
      <div className="stack-2.5">
        {data.rows.map(({ market, position }) => {
          const kind = marketKind(market, now);
          const isLegacyV1 = !(market.startTs && market.startTs > 0);
          const claimable = isLegacyV1 ? 0n : claimableOf(market, position);
          const isBackfilledVoid = isVoidedStatus(market.status) && market.finishTs <= 0;
          const claimAnchor = groupKey === "claimable" ? "#settle-claim" : "";
          const rowHref = "/markets/" + market.address.toBase58() + claimAnchor;
          const yesLost = market.status === "resolved" && market.winner === "no" && position.yes > 0n;
          const noLost = market.status === "resolved" && market.winner === "yes" && position.no > 0n;
          const rowEst = rowEstimateUsdt(market, position, now);

          const preset = feedByState(market.ocr2State);
          const quote = preset ? quotes[preset.key] : undefined;
          const quoteValid = Boolean(
            market.status === "open" &&
              quotesReady &&
              quote?.available &&
              quote?.price != null &&
              !isQuoteStale(quote, nowMs)
          );
          const thresholdNum = Number(market.threshold) * 10 ** -market.priceDecimals;
          const aheadSide: "YES" | "NO" | null =
            quoteValid && Number.isFinite(thresholdNum) && thresholdNum > 0
              ? (
                  market.settleAbove
                    ? (quote!.price as number) >= thresholdNum
                    : (quote!.price as number) < thresholdNum
                )
                ? "YES"
                : "NO"
              : null;

          const actionKey =
            groupKey === "claimable"
              ? "me.actionClaim"
              : groupKey === "open"
                ? kind === "live"
                  ? "markets.open"
                  : !isLegacyV1 && kind === "awaiting"
                    ? "markets.actionSettle"
                    : !isLegacyV1 && kind === "voidable"
                      ? "markets.actionVoid"
                      : "markets.view"
                : "markets.view";

          return (
            <Link
              key={`${groupKey}-${market.address.toBase58()}`}
              href={rowHref}
              className="surface stack-2.5 p-3.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="line-clamp-2 text-sm font-semibold leading-snug text-[var(--ink-strong)]">
                    {questionTitle(market)}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500">
                    <span>
                      {kindLabel(kind, market)} ·{" "}
                      {kind === "live" ? (
                        <TickingCountdown expiry={market.expiry} />
                      ) : (
                        timeCopy(market, now)
                      )}
                    </span>
                    {aheadSide ? (
                      <span
                        className={
                          aheadSide === "YES"
                            ? "font-medium text-[var(--yes)]"
                            : "font-medium text-[var(--no)]"
                        }
                      >
                        · <StableText k="me.rowAhead" vars={{ side: aheadSide }} />
                      </span>
                    ) : null}
                  </div>
                </div>
                <ChevronRight className="mt-0.5 h-4 w-4 shrink-0 text-zinc-500" aria-hidden />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="border border-[var(--hair)] bg-[var(--seg-bg)] px-2.5 py-2">
                  <div className="text-[10px] font-semibold text-[var(--yes)]">YES</div>
                  <div
                    className={cx(
                      "num mt-0.5 text-sm font-semibold",
                      yesLost ? "text-zinc-500 line-through" : "text-[var(--ink-strong)]"
                    )}
                  >
                    {formatFixed(position.yes, market.decimals, 2)}
                  </div>
                </div>
                <div className="border border-[var(--hair)] bg-[var(--seg-bg)] px-2.5 py-2">
                  <div className="text-[10px] font-semibold text-[var(--no)]">NO</div>
                  <div
                    className={cx(
                      "num mt-0.5 text-sm font-semibold",
                      noLost ? "text-zinc-500 line-through" : "text-[var(--ink-strong)]"
                    )}
                  >
                    {formatFixed(position.no, market.decimals, 2)}
                  </div>
                </div>
              </div>

              {isLegacyV1 && isFinalizedStatus(market.status) && !isBackfilledVoid ? (
                <p className="text-[11px] leading-4 text-[var(--warn)]">
                  <StableText k="market.legacyNote" block />
                </p>
              ) : null}

              <div className="flex items-center justify-between gap-2 border-t border-[var(--hair)] pt-2 text-xs">
                <div className="num text-zinc-400">
                  {groupKey === "claimable" && claimable > 0n ? (
                    <span className="font-semibold text-[var(--yes)]">
                      <StableText
                        k="me.rowRedeemable"
                        vars={{ amount: money(claimable, market.decimals) }}
                      />
                    </span>
                  ) : market.status === "open" && (position.yes > 0n || position.no > 0n) ? (
                    <StableText
                      k="me.rowEstValue"
                      vars={{ amount: `~${rowEst.toFixed(2)} ${COLLATERAL_SYMBOL}` }}
                    />
                  ) : market.status === "resolved" ? (
                    isLegacyV1 ? (
                      (yesLost && position.no === 0n) || (noLost && position.yes === 0n) ? (
                        <StableText k="me.lostZero" />
                      ) : (
                        "—"
                      )
                    ) : yesLost || noLost ? (
                      <StableText k="me.lostZero" />
                    ) : (
                      "—"
                    )
                  ) : (
                    "—"
                  )}
                </div>
                <span
                  className={cx(
                    "font-medium",
                    groupKey === "claimable" ? "text-[var(--yes)]" : "text-[var(--ink-strong)]"
                  )}
                >
                  <StableText k={actionKey} align="end" /> →
                </span>
              </div>
            </Link>
          );
        })}

        <MobilePagination
          page={data.page}
          totalPages={data.totalPages}
          onPageChange={(next) => setGroupPage(groupKey, next)}
        />
      </div>
    );
  };

  return (
    <div className="stack-4 fade-in" data-testid="mobile-me-page">
      <div className="flex items-center justify-between gap-2">
        <h1 className="m-title">
          <StableText k="me.title" />
        </h1>
        <DataFreshness
          updatedAt={
            Math.max(
              positionsQuery.updatedAt ?? 0,
              walletBalance.updatedAt ?? 0,
              isSandbox ? balanceUpdatedAt ?? 0 : 0
            ) || null
          }
          refreshing={positionsQuery.refreshing || walletBalance.refreshing}
          staleError={Boolean(
            positionsQuery.isStaleError ||
              (positionsQuery.error && hasAnyPosition) ||
              syncMode === "stale" ||
              walletBalance.stale ||
              Boolean(walletBalance.error && !walletBalance.data) ||
              (isSandbox && balanceStale)
          )}
          onRefresh={() => {
            void positionsQuery.reload(true);
            void redemptionsQuery.refetch();
            void walletBalance.refetch();
          }}
        />
      </div>

      {/* Hero Account Overview */}
      <section className="surface stack-3.5 p-4" data-testid="mobile-account-overview">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[11px] text-zinc-500">
              <StableText k="me.acctTotal" />
            </div>
            <div className="num mt-0.5 text-[26px] font-semibold leading-tight text-[var(--ink-strong)]">
              {totalUsdt != null
                ? hideBalances
                  ? maskAmount("", true)
                  : openPositionEstUsdt > 0
                    ? `~${totalUsdt.toFixed(2)}`
                    : totalUsdt.toFixed(2)
                : "—"}
            </div>
          </div>
          <button
            type="button"
            onClick={toggleBalances}
            aria-label={t(hideBalances ? "common.showBalances" : "common.hideBalances")}
            className="grid h-9 w-9 place-items-center border border-[var(--hair)] bg-[var(--seg-bg)] text-zinc-400"
          >
            {hideBalances ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
          </button>
        </div>

        {!isSandbox && !walletBalance.data && walletBalance.error ? (
          <div className="flex items-center justify-between gap-2 border border-[var(--warn)]/40 bg-[var(--warn-soft)] px-3 py-2 text-xs text-[var(--warn)]">
            <StableText k="me.balanceError" />
            <button
              type="button"
              onClick={() => void walletBalance.refetch()}
              className="link-accent font-medium underline"
            >
              <StableText k="common.retry" />
            </button>
          </div>
        ) : null}

        <div className="grid grid-cols-2 gap-2">
          <div className="border border-[var(--hair)] bg-[var(--seg-bg)] p-2.5">
            <div className="text-[10px] text-zinc-500">
              <StableText k={isSandbox ? "me.acctTestBalance" : "me.acctAvailable"} />
            </div>
            <div className="num mt-0.5 text-sm font-medium text-[var(--ink-strong)]">
              {availableUsdt != null
                ? maskAmount(availableUsdt.toFixed(2), hideBalances)
                : walletBalance.loading
                  ? "…"
                  : "—"}
            </div>
          </div>
          <div className="border border-[var(--hair)] bg-[var(--seg-bg)] p-2.5">
            <div className="text-[10px] text-zinc-500">
              <StableText k="me.acctRedeemable" />
            </div>
            <div
              className={cx(
                "num mt-0.5 text-sm font-medium",
                claimTotal > 0 ? "text-[var(--yes)]" : "text-[var(--ink-strong)]"
              )}
            >
              {maskAmount(claimTotal.toFixed(2), hideBalances)}
            </div>
          </div>
          <div className="border border-[var(--hair)] bg-[var(--seg-bg)] p-2.5">
            <div className="text-[10px] text-zinc-500">
              <StableText k="me.acctPositionEst" />
            </div>
            <div className="num mt-0.5 text-sm font-medium text-[var(--ink-strong)]">
              {hideBalances
                ? maskAmount("", true)
                : openPositionEstUsdt > 0
                  ? `~${openPositionEstUsdt.toFixed(2)}`
                  : "0.00"}
            </div>
          </div>
          <div className="border border-[var(--hair)] bg-[var(--seg-bg)] p-2.5">
            <div className="text-[10px] text-zinc-500">
              <StableText k="me.acctMakerPending" />
            </div>
            <div className="num mt-0.5 text-sm font-medium text-[var(--ink-strong)]">
              {maskAmount(summary.sumPending.toFixed(4), hideBalances)}
            </div>
          </div>
        </div>

        {isSandbox ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hair)] pt-2.5 text-xs">
            <div className="flex items-center gap-1.5">
              <span className="font-medium text-white">{t("mobile.sandboxConnected")}</span>
              <CopyText value={wallet} label={shorten(wallet, 4, 4)} />
              {explorerAccountHref ? (
                <a
                  href={explorerAccountHref}
                  target="_blank"
                  rel="noreferrer"
                  aria-label="Explorer"
                  className="text-zinc-400"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              ) : null}
            </div>
            <button
              type="button"
              disabled={locked}
              onClick={() => openWalletModal()}
              className="link-accent text-xs font-medium disabled:opacity-50"
            >
              <StableText k="sandbox.connectReal" />
            </button>
            <p className="w-full text-[11px] text-zinc-500">
              <StableText k={storageAvailable ? "sandbox.meBarNote" : "sandbox.memoryOnlyNote"} />
            </p>
          </div>
        ) : (
          <div className="flex items-center justify-between border-t border-[var(--hair)] pt-2.5 text-xs">
            <span className="text-zinc-500">
              <StableText k="me.acctSol" />
            </span>
            <span className="num font-medium text-zinc-200">
              {walletBalance.data
                ? maskAmount((walletBalance.data.solLamports / 1e9).toFixed(4), hideBalances, "SOL")
                : "—"}
            </span>
          </div>
        )}
      </section>

      {/* Unclaimed alert banner */}
      {claimCount > 0 || lpUnclaimed ? (
        <div className="surface stack-1.5 border-[var(--warn-line)] bg-[var(--warn-soft)] p-3.5 text-xs leading-relaxed text-[var(--warn)]">
          {claimCount > 0 ? (
            <p>
              <StableText
                k={claimCount === 1 ? "me.unclaimedBannerOne" : "me.unclaimedBanner"}
                vars={{
                  count: claimCount,
                  amount: `${claimTotal.toFixed(2)} ${COLLATERAL_SYMBOL}`,
                }}
                block
              />
            </p>
          ) : null}
          {lpUnclaimed ? (
            <p>
              <StableText k="me.unclaimedLp" block />
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Horizontally scrollable portfolio tabs */}
      <div className="m-scroll-x gap-1.5" role="tablist">
        {tabs.map((tab) => {
          const on = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => setActiveTab(tab.id)}
              className={cx(
                "inline-flex h-9 shrink-0 items-center gap-1.5 border px-3 text-xs font-medium transition-colors",
                on
                  ? "border-[var(--accent)] bg-[var(--accent)] text-[var(--on-accent)]"
                  : "border-[var(--hair)] bg-[var(--seg-bg)] text-[var(--ink-2)]"
              )}
            >
              <span>{t(tab.labelKey)}</span>
              <span
                className={cx(
                  "num text-[11px]",
                  on ? "opacity-80" : tab.id === "claimable" && tab.count > 0 ? "text-[var(--yes)]" : "text-zinc-500"
                )}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Active tab body */}
      {activeTab === "open"
        ? renderBetGroup("open", groups.open)
        : activeTab === "claimable"
          ? renderBetGroup("claimable", groups.claimable)
          : activeTab === "settled"
            ? renderBetGroup("settled", groups.settled)
            : activeTab === "lpPending"
              ? groups.lpPending.total > 0 ? (
                  <div className="stack-2.5">
                    {groups.lpPending.rows.map(({ market, position }) => {
                      const kind = marketKind(market, now);
                      const isLegacyV1 = !(market.startTs && market.startTs > 0);
                      const isBackfilledVoid = isVoidedStatus(market.status) && market.finishTs <= 0;
                      const canWithdrawFinalized =
                        isFinalizedStatus(market.status) && !isLegacyV1 && !isBackfilledVoid;
                      const lpPct = formatPoolSharePct(position.lpShares, market.totalLpShares);
                      const rowHref =
                        "/markets/" +
                        market.address.toBase58() +
                        (canWithdrawFinalized ? "#lp-withdraw" : "");
                      return (
                        <Link
                          key={`lp-${market.address.toBase58()}`}
                          href={rowHref}
                          className="surface stack-2.5 p-3.5"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="line-clamp-2 text-sm font-semibold text-[var(--ink-strong)]">
                                {questionTitle(market)}
                              </div>
                              <div className="mt-1 text-[11px] text-zinc-500">
                                {kindLabel(kind, market)} ·{" "}
                                {kind === "live" ? (
                                  <TickingCountdown expiry={market.expiry} />
                                ) : (
                                  timeCopy(market, now)
                                )}
                              </div>
                            </div>
                            <ChevronRight className="h-4 w-4 shrink-0 text-zinc-500" aria-hidden />
                          </div>
                          <div className="grid grid-cols-2 gap-2 text-xs">
                            <div className="border border-[var(--hair)] bg-[var(--seg-bg)] p-2.5">
                              <div className="text-[10px] text-zinc-500">{t("me.shares")}</div>
                              <div className="num mt-0.5 text-sm font-semibold text-white">
                                {formatFixed(position.lpShares, market.decimals, 2)}
                              </div>
                              {lpPct ? <div className="num text-[10px] text-zinc-400">{lpPct}</div> : null}
                            </div>
                            <div className="border border-[var(--hair)] bg-[var(--seg-bg)] p-2.5">
                              <div className="text-[10px] text-zinc-500">{t("me.lpPending")}</div>
                              <div className="num mt-0.5 text-sm font-semibold text-white">
                                {formatFixed(
                                  pendingValueOf(
                                    {
                                      status: market.status,
                                      winner: market.winner,
                                      yesPrice: livePricesOf(market, now).yesPrice,
                                    },
                                    position
                                  ),
                                  market.decimals,
                                  4
                                )}
                              </div>
                            </div>
                          </div>
                        </Link>
                      );
                    })}
                    <MobilePagination
                      page={groups.lpPending.page}
                      totalPages={groups.lpPending.totalPages}
                      onPageChange={(next) => setGroupPage("lpPending", next)}
                    />
                  </div>
                ) : (
                  <StateBlock kind="empty" title={<StableText k="me.emptyPending" />} />
                )
              : redemptionsQuery.isError ? (
                  <StateBlock
                    kind="error"
                    title={<StableText k="me.redeemError" />}
                    body={<StableText k="me.redeemErrorHint" block />}
                    action={
                      <Button
                        type="button"
                        tone="secondary"
                        className="w-full"
                        onClick={() => void redemptionsQuery.refetch()}
                      >
                        <StableText k="common.retry" align="center" />
                      </Button>
                    }
                  />
                ) : redemptions.length === 0 ? (
                  <StateBlock kind="empty" title={<StableText k="me.emptyRedeem" />} />
                ) : (
                  (() => {
                    const totalPages = Math.ceil(redemptions.length / GROUP_PAGE_SIZE);
                    const safePage = Math.min(Math.max(1, historyPage), totalPages);
                    const pageItems = redemptions.slice(
                      (safePage - 1) * GROUP_PAGE_SIZE,
                      safePage * GROUP_PAGE_SIZE
                    );
                    return (
                      <div className="stack-2.5">
                        {pageItems.map((row) => {
                          const href = explorerTx(row.signature, settings.cluster);
                          const address = row.market.toBase58();
                          const market = rows.find((r) => r.market.address.equals(row.market))?.market;
                          const symbol =
                            row.mint.toBase58() === settings.collateralMint
                              ? COLLATERAL_SYMBOL
                              : shorten(row.mint.toBase58());
                          return (
                            <div key={row.id} className="surface stack-2 p-3.5 text-xs">
                              <div className="flex items-center justify-between gap-2 text-zinc-400">
                                <StableText k="me.redeemTx" />
                                <span className="num text-zinc-500">
                                  {row.when ? formatUnix(row.when) : "—"}
                                </span>
                              </div>
                              <Link className="link-accent text-sm font-medium" href={`/markets/${address}`}>
                                {market?.title ? questionTitle(market) : row.title || shorten(address)}
                              </Link>
                              <div className="flex items-center justify-between gap-2">
                                <div className="num flex items-center gap-2 text-sm text-zinc-200">
                                  {row.side ? <strong>{row.side}</strong> : null}
                                  {row.payout ? (
                                    <span
                                      title={`${toUi(row.payout.atoms, row.payout.decimals, row.payout.decimals)} ${symbol}`}
                                    >
                                      {formatFixed(row.payout.atoms, row.payout.decimals, 2)} {symbol}
                                    </span>
                                  ) : null}
                                </div>
                                {href ? (
                                  <a
                                    href={href}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="link-accent text-xs"
                                  >
                                    <StableText k="tx.view" />
                                  </a>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                        <MobilePagination
                          page={safePage}
                          totalPages={totalPages}
                          onPageChange={setHistoryPage}
                        />
                      </div>
                    );
                  })()
                )}
    </div>
  );
}
