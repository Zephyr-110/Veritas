"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useMarketPhaseTime, useMarketsInfinite, useMarketsPage } from "@/hooks/use-markets";
import { listSection, marketKind, questionTitle, type DurationFilter } from "@/lib/display";
import { localizeError } from "@/lib/errors";
import { SimOrderPreview } from "@/components/sim-preview";
import { Button, DataFreshness, SegTabs, StableText, StateBlock, cx } from "@/components/ui";
import { TickingCountdown } from "@/components/live";
import { useEffectivePublicKey } from "@/components/guest-session";
import { useT } from "@/i18n/provider";
import type { MarketView } from "@/lib/markets";
import { MobileMarketList } from "./mobile-market-card";

type Tape = "hot" | "unsettled" | "history";

const DURATION_FILTERS: ReadonlyArray<{
  id: DurationFilter;
  labelKey:
    | "markets.filterAll"
    | "markets.filter2m"
    | "markets.filter15m"
    | "markets.filter24h"
    | "markets.filterOther";
}> = [
  { id: "all", labelKey: "markets.filterAll" },
  { id: "2m", labelKey: "markets.filter2m" },
  { id: "15m", labelKey: "markets.filter15m" },
  { id: "24h", labelKey: "markets.filter24h" },
  { id: "other", labelKey: "markets.filterOther" },
];

const PAGE_SIZE = 30;

function parseTapeParam(raw: string | null | undefined): Tape {
  return raw === "hot" || raw === "unsettled" || raw === "history" ? raw : "hot";
}

export function MobileMarketsPage() {
  const publicKey = useEffectivePublicKey();
  const t = useT();
  const searchParams = useSearchParams();
  const tapeParam = searchParams?.get("tape");
  const [tape, setTape] = useState<Tape>(() => parseTapeParam(tapeParam));
  const [duration, setDuration] = useState<DurationFilter>("all");
  const [rulesOpen, setRulesOpen] = useState(false);
  const prevTapeParamRef = useRef(tapeParam);

  useEffect(() => {
    if (prevTapeParamRef.current === tapeParam) return;
    prevTapeParamRef.current = tapeParam;
    const nextTape = parseTapeParam(tapeParam);
    setTape(nextTape);
    if (nextTape !== "history") {
      setDuration((prev) => (prev === "2m" ? "all" : prev));
    }
  }, [tapeParam]);

  const visibleDurationFilters = useMemo(
    () => (tape === "history" ? DURATION_FILTERS : DURATION_FILTERS.filter((chip) => chip.id !== "2m")),
    [tape]
  );

  const handleSelectTape = (nextTape: Tape) => {
    setTape(nextTape);
    if (nextTape !== "history" && duration === "2m") {
      setDuration("all");
    }
  };

  const liveQuery = useMarketsPage({
    section: "live",
    duration,
    page: 1,
    pageSize: PAGE_SIZE,
    enabled: tape === "hot",
  });
  const railLiveQuery = useMarketsPage({
    section: "live",
    duration: "all",
    page: 1,
    pageSize: 1,
    enabled: tape !== "hot" || duration !== "all",
  });
  const unsettledQuery = useMarketsInfinite({
    section: "unsettled",
    duration,
    pageSize: PAGE_SIZE,
    enabled: tape === "unsettled",
  });

  const phaseSource = useMemo(
    () =>
      tape === "hot"
        ? liveQuery.markets
        : tape === "unsettled"
          ? unsettledQuery.markets
          : railLiveQuery.markets,
    [liveQuery.markets, unsettledQuery.markets, railLiveQuery.markets, tape]
  );
  const now = useMarketPhaseTime(phaseSource);

  const liveMarkets = useMemo(
    () =>
      liveQuery.markets
        .filter((m) => listSection(marketKind(m, now)) === "live")
        .sort((a, b) => a.expiry - b.expiry),
    [liveQuery.markets, now]
  );

  const unsettledMarkets = useMemo(
    () =>
      unsettledQuery.markets
        .filter((m) => listSection(marketKind(m, now)) === "unsettled")
        .sort((a, b) => b.expiry - a.expiry),
    [unsettledQuery.markets, now]
  );

  const historyEnabled =
    tape === "history" || (tape === "hot" && !liveQuery.loading && liveMarkets.length === 0);
  const historyQuery = useMarketsInfinite({
    section: "ended",
    duration,
    pageSize: PAGE_SIZE,
    enabled: historyEnabled,
  });

  const endedMarkets = useMemo(
    () =>
      historyQuery.markets
        .filter((m) => listSection(marketKind(m, now)) === "ended")
        .sort((a, b) => b.expiry - a.expiry),
    [historyQuery.markets, now]
  );

  const railSource = tape === "hot" && duration === "all" ? liveQuery : railLiveQuery;
  const railLiveMarkets = useMemo(
    () =>
      railSource.markets
        .filter((m) => listSection(marketKind(m, now)) === "live")
        .sort((a, b) => a.expiry - b.expiry),
    [now, railSource.markets]
  );

  const showSim = !publicKey && !railSource.loading && railLiveMarkets.length === 0;

  useEffect(() => {
    if (!showSim || typeof window === "undefined" || window.location.hash !== "#sim-preview") return;
    const raf = window.requestAnimationFrame(() => {
      document.getElementById("sim-preview")?.scrollIntoView({ block: "start" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [showSim]);

  const currentLive: MarketView | null = railLiveMarkets[0] ?? null;

  const activeError =
    tape === "hot"
      ? liveQuery.error
      : tape === "unsettled"
        ? unsettledQuery.error
        : historyQuery.error;
  const hasAnyRows =
    tape === "hot"
      ? liveMarkets.length > 0 || endedMarkets.length > 0
      : tape === "unsettled"
        ? unsettledMarkets.length > 0
        : endedMarkets.length > 0;
  const initialLoading =
    tape === "hot"
      ? (liveQuery.loading && !liveQuery.markets.length) ||
        (historyEnabled && liveMarkets.length === 0 && historyQuery.loading && !historyQuery.markets.length)
      : tape === "unsettled"
        ? unsettledQuery.loading && !unsettledQuery.markets.length
        : historyQuery.loading && !historyQuery.markets.length;

  const reload = async () => {
    await Promise.all([
      tape === "hot" ? liveQuery.reload() : Promise.resolve(),
      tape === "unsettled" ? unsettledQuery.reload() : Promise.resolve(),
      historyEnabled ? historyQuery.reload() : Promise.resolve(),
      tape !== "hot" || duration !== "all" ? railLiveQuery.reload() : Promise.resolve(),
    ]);
  };

  const updatedAt =
    tape === "hot"
      ? liveQuery.updatedAt ?? historyQuery.updatedAt
      : tape === "unsettled"
        ? unsettledQuery.updatedAt
        : historyQuery.updatedAt;
  const refreshing =
    tape === "hot"
      ? liveQuery.refreshing || historyQuery.refreshing
      : tape === "unsettled"
        ? unsettledQuery.refreshing
        : historyQuery.refreshing;
  const isStaleError =
    tape === "hot"
      ? liveQuery.isStaleError || historyQuery.isStaleError
      : tape === "unsettled"
        ? unsettledQuery.isStaleError
        : historyQuery.isStaleError;

  const endedPreview = tape === "hot" && liveMarkets.length === 0 && endedMarkets.length > 0;
  type SectionSpec = {
    key: "live" | "unsettled" | "ended";
    titleKey: "markets.live" | "markets.unsettled" | "markets.ended";
    rows: MarketView[];
    emptyTitleKey: "markets.emptyLiveTitle" | "markets.emptyUnsettledTitle" | "markets.emptyEndedTitle";
    emptyBodyKey?: "markets.emptyLiveBody" | "markets.emptyEndedBody";
  };
  const sections: SectionSpec[] =
    tape === "hot"
      ? [
          {
            key: "live",
            titleKey: "markets.live",
            rows: liveMarkets,
            emptyTitleKey: "markets.emptyLiveTitle",
            emptyBodyKey: "markets.emptyLiveBody",
          },
          ...(endedPreview
            ? [
                {
                  key: "ended" as const,
                  titleKey: "markets.ended" as const,
                  rows: endedMarkets,
                  emptyTitleKey: "markets.emptyEndedTitle" as const,
                  emptyBodyKey: "markets.emptyEndedBody" as const,
                },
              ]
            : []),
        ]
      : tape === "unsettled"
        ? [
            {
              key: "unsettled",
              titleKey: "markets.unsettled",
              rows: unsettledMarkets,
              emptyTitleKey: "markets.emptyUnsettledTitle",
            },
          ]
        : [
            {
              key: "ended",
              titleKey: "markets.ended",
              rows: endedMarkets,
              emptyTitleKey: "markets.emptyEndedTitle",
              emptyBodyKey: "markets.emptyEndedBody",
            },
          ];

  return (
    <div className="stack-4 fade-in" data-testid="mobile-markets-page">
      {/* Sticky tape switcher + duration chips */}
      <div className="m-subbar -mt-3.5 stack-2.5">
        <SegTabs
          value={tape}
          onChange={handleSelectTape}
          options={[
            { value: "hot", label: <StableText k="markets.hot" align="center" /> },
            { value: "unsettled", label: <StableText k="markets.unsettled" align="center" /> },
            { value: "history", label: <StableText k="markets.history" align="center" /> },
          ]}
        />

        <div className="flex items-center justify-between gap-2">
          <div className="m-scroll-x min-w-0 flex-1 gap-1.5" role="group" aria-label={t("markets.title")}>
            {visibleDurationFilters.map((chip) => {
              const active = duration === chip.id;
              return (
                <button
                  key={chip.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setDuration(chip.id)}
                  className={cx(
                    "h-8 shrink-0 border px-3 text-xs transition-colors",
                    active
                      ? "border-[var(--accent)] bg-[var(--accent)] font-medium text-[var(--on-accent)]"
                      : "border-[var(--hair)] bg-[var(--seg-bg)] text-[var(--ink-2)]"
                  )}
                >
                  <StableText k={chip.labelKey} align="center" />
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Freshness row */}
      <div className="flex items-center justify-between gap-2">
        <h1 className="m-title">
          <StableText k="markets.title" />
        </h1>
        <DataFreshness
          updatedAt={updatedAt}
          refreshing={refreshing}
          staleError={isStaleError}
          onRefresh={() => void reload()}
        />
      </div>

      {/* Featured active round highlight */}
      {currentLive && tape !== "hot" ? (
        <Link
          href={`/markets/${currentLive.address.toBase58()}`}
          className="surface flex items-center justify-between gap-3 p-3.5"
        >
          <div className="min-w-0 stack-0.5">
            <span className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--yes)]">
              <span className="live-dot h-1.5 w-1.5 rounded-full bg-[var(--yes)]" />
              <StableText k="markets.thisRound" />
            </span>
            <span className="truncate text-sm font-medium text-[var(--ink-strong)]">
              {questionTitle(currentLive)}
            </span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <TickingCountdown expiry={currentLive.expiry} className="text-sm font-semibold text-[var(--ink-strong)]" />
            <ChevronRight className="h-4 w-4 text-zinc-400" aria-hidden />
          </div>
        </Link>
      ) : null}

      {/* Main content */}
      {activeError && !hasAnyRows ? (
        <StateBlock
          kind="error"
          title={t("markets.loadError", { error: localizeError(activeError) })}
          body={<StableText k="markets.loadHint" block />}
          action={
            <Button type="button" tone="secondary" className="w-full" onClick={() => void reload()}>
              <StableText k="common.tryAgain" align="center" />
            </Button>
          }
        />
      ) : initialLoading && !hasAnyRows ? (
        <div className="stack-2.5">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="surface stack-2.5 p-3.5">
              <div className="sk h-4 w-32" />
              <div className="sk h-5 w-4/5" />
              <div className="grid grid-cols-2 gap-2">
                <div className="sk h-10 w-full" />
                <div className="sk h-10 w-full" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="stack-5">
          {sections.map((section) => (
            <section key={section.key} className="stack-2.5">
              <h2 className="section-title">
                <StableText k={section.titleKey} />
              </h2>
              {section.rows.length ? (
                <MobileMarketList markets={section.rows} useIndexedVault />
              ) : (
                <StateBlock
                  kind="empty"
                  title={<StableText k={section.emptyTitleKey} />}
                  body={section.emptyBodyKey ? <StableText k={section.emptyBodyKey} block /> : undefined}
                  action={
                    duration !== "all" ? (
                      <Button type="button" tone="secondary" className="w-full" onClick={() => setDuration("all")}>
                        <StableText k="markets.clearFilter" align="center" />
                      </Button>
                    ) : section.key === "unsettled" ? undefined : (
                      <Link href="/create" className="w-full">
                        <Button
                          type="button"
                          tone={section.key === "live" ? "primary" : "secondary"}
                          className="w-full"
                        >
                          <StableText k="markets.emptyCta" align="center" />
                        </Button>
                      </Link>
                    )
                  }
                />
              )}

              {section.key === "unsettled" && unsettledQuery.hasMore ? (
                <Button
                  type="button"
                  tone="secondary"
                  className="h-11 w-full"
                  busy={unsettledQuery.loadingMore}
                  onClick={() => void unsettledQuery.loadMore()}
                >
                  <StableText k="markets.loadMore" align="center" />
                </Button>
              ) : null}

              {section.key === "ended" && historyQuery.hasMore ? (
                <Button
                  type="button"
                  tone="secondary"
                  className="h-11 w-full"
                  busy={historyQuery.loadingMore}
                  onClick={() => void historyQuery.loadMore()}
                >
                  <StableText k="markets.loadMore" align="center" />
                </Button>
              ) : null}
            </section>
          ))}
        </div>
      )}

      {showSim ? <SimOrderPreview /> : null}

      {/* Collapsible Rules Summary */}
      <div className="surface overflow-hidden">
        <button
          type="button"
          onClick={() => setRulesOpen((v) => !v)}
          aria-expanded={rulesOpen}
          className="flex h-11 w-full items-center justify-between px-3.5 text-left"
        >
          <span className="section-title">
            <StableText k="markets.rulesTitle" />
          </span>
          <ChevronDown
            className={cx("h-4 w-4 text-zinc-400 transition-transform", rulesOpen && "rotate-180")}
            aria-hidden
          />
        </button>
        {rulesOpen ? (
          <div className="stack-2 border-t border-[var(--hair)] px-3.5 py-3 text-xs leading-relaxed text-zinc-400">
            <p>{t("markets.rule1")}</p>
            <p>{t("markets.rule2")}</p>
            <p>{t("markets.rule3")}</p>
            <Link href="/help" className="link-accent inline-block pt-1 text-xs">
              {t("markets.rulesMore")}
            </Link>
          </div>
        ) : null}
      </div>
    </div>
  );
}
