"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import {
  BarChart3,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Droplets,
  ExternalLink,
  Home,
  PlusSquare,
  SlidersHorizontal,
  Wallet,
} from "lucide-react";
import {
  DEFAULT_CLUSTER,
  DEFAULT_COLLATERAL_MINT,
  DEFAULT_PROGRAM_ID,
  DEFAULT_RPC,
  GITHUB_REPO,
} from "@/lib/constants";
import { pickSandboxQuickMarket } from "@/lib/display";
import { explorerAccount, formatFixed, shorten } from "@/lib/format";
import { isIosBrowser, markUserWalletSelect } from "@/lib/mwa";
import { PHANTOM_DEEPLINK_WALLET_NAME } from "@/lib/phantom-deeplink";
import { deserializeMarket, type MarketsPageResponse } from "@/lib/market-dto";
import type { MarketView } from "@/lib/markets";
import type { ClusterName } from "@/lib/types";
import { isMarketDetailPathname } from "@/lib/viewport";
import { MASKED_BALANCE, useBalanceVisibility } from "@/hooks/use-balance-visibility";
import { useT } from "@/i18n/provider";
import { PulseAreaMark } from "@/components/logo-marks";
import { useRefresh, useSettings, useToasts } from "@/components/providers";
import { useGuestSession } from "@/components/guest-session";
import {
  Button,
  CopyText,
  Field,
  IosNoWalletGuidance,
  LangSwitch,
  StableText,
  TextInput,
  ThemeToggle,
  cx,
  openFaucetMenu,
  openWalletModal,
  useFaucetMenuState,
  useWalletModalState,
} from "@/components/ui";
import { MobileSheet } from "./mobile-sheet";

function clusterKey(
  cluster: string
): "cluster.mainnet" | "cluster.local" | "cluster.devnet" | "cluster.testnet" {
  if (cluster === "mainnet-beta") return "cluster.mainnet";
  if (cluster === "localnet") return "cluster.local";
  if (cluster === "testnet") return "cluster.testnet";
  return "cluster.devnet";
}

function MobileWalletSheet() {
  const [isOpen, setOpen] = useWalletModalState();
  const { publicKey, connected, connecting, wallet, wallets, select, connect, disconnect } =
    useWallet();
  const { settings } = useSettings();
  const { isReal, isSandbox, hasSavedKey, entering, locked, lastError, clearError, enterSandbox } =
    useGuestSession();
  const t = useT();
  const clearErrorRef = useRef(clearError);
  clearErrorRef.current = clearError;

  useEffect(() => {
    if (!isOpen) {
      clearErrorRef.current?.();
    }
  }, [isOpen]);

  const installed = wallets.filter(
    (w) => w.readyState === "Installed" || w.readyState === "Loadable"
  );

  const addr = publicKey?.toBase58() ?? "";
  const explorerHref = addr ? explorerAccount(addr, settings.cluster) : null;

  return (
    <MobileSheet
      open={isOpen}
      onClose={() => setOpen(false)}
      testId="mobile-wallet-sheet"
      backdropClassName="z-[75]"
      title={
        connected && publicKey ? (
          <StableText k="mobile.walletConnected" />
        ) : (
          <StableText k="wallet.modalTitle" />
        )
      }
    >
      {connected && publicKey ? (
        <div className="stack-4">
          <div className="stack-2 border border-[var(--hair)] bg-[var(--seg-bg)] p-3.5">
            <div className="flex items-center justify-between gap-2 text-[11px] uppercase tracking-wider text-zinc-500">
              <span>Solana</span>
              {explorerHref ? (
                <a
                  href={explorerHref}
                  target="_blank"
                  rel="noreferrer"
                  className="link-accent inline-flex items-center gap-1 normal-case tracking-normal text-xs"
                >
                  <span>Solana Explorer</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2">
              <code className="min-w-0 overflow-x-auto whitespace-nowrap font-mono text-xs text-zinc-200">
                {addr}
              </code>
              <CopyText value={addr} label={t("common.copy")} />
            </div>
          </div>

          <div className="stack-2">
            <Button
              type="button"
              tone="secondary"
              className="h-11 w-full"
              onClick={() => {
                setOpen(false);
                openFaucetMenu();
              }}
            >
              <Droplets className="h-4 w-4" aria-hidden />
              <StableText k="nav.faucet" align="center" />
            </Button>
            <Button
              type="button"
              tone="secondary"
              className="h-11 w-full text-[var(--no)]"
              onClick={() => {
                void disconnect();
                setOpen(false);
              }}
            >
              <StableText k="wallet.disconnect" align="center" />
            </Button>
          </div>
        </div>
      ) : (
        <div className="stack-4">
          {!isReal && !isSandbox ? (
            <div className="stack-2.5 border border-[var(--line)] bg-[var(--seg-bg)] p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-white">
                  <StableText k="sandbox.title" />
                </span>
                <span className="num text-[11px] text-zinc-400">
                  <StableText k="nav.faucetSandboxTag" align="end" />
                </span>
              </div>
              <p className="text-xs leading-relaxed text-zinc-400">
                <StableText k="sandbox.modalBody" block />
              </p>
              <Button
                type="button"
                tone="primary"
                className="h-11 w-full text-sm"
                busy={entering}
                disabled={locked}
                onClick={async () => {
                  const ok = await enterSandbox();
                  if (ok) setOpen(false);
                }}
              >
                <StableText
                  k={hasSavedKey ? "sandbox.resumeAction" : "sandbox.enterAction"}
                  align="center"
                />
              </Button>
              {lastError ? (
                <p
                  role="alert"
                  className="border border-[var(--no)]/45 bg-[var(--no-soft)] px-2.5 py-2 text-xs leading-relaxed text-[var(--no)]"
                >
                  {lastError}
                </p>
              ) : null}
            </div>
          ) : null}

          {installed.length > 0 ? (
            <div className="stack-2.5">
              <p className="text-xs text-zinc-400">
                <StableText k="wallet.detected" block />
              </p>
              <div className="stack-2">
                {installed.map((w) => (
                  <button
                    key={w.adapter.name}
                    type="button"
                    disabled={locked}
                    onClick={() => {
                      setOpen(false);
                      if (wallet?.adapter.name === w.adapter.name) {
                        if (!connected && !connecting) {
                          void connect().catch(() => {});
                        }
                        return;
                      }
                      markUserWalletSelect();
                      select(w.adapter.name);
                    }}
                    className="flex h-12 w-full items-center justify-between border border-[var(--card-line)] bg-[var(--seg-bg)] px-4 text-sm font-medium text-white transition-colors active:bg-[var(--seg-thumb)] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="flex items-center gap-3">
                      {w.adapter.icon ? (
                        <img src={w.adapter.icon} alt="" className="h-5 w-5 shrink-0" />
                      ) : null}
                      <span>
                        {w.adapter.name === PHANTOM_DEEPLINK_WALLET_NAME ? (
                          <StableText k="mwa.phantomDeeplinkWallet" />
                        ) : (
                          w.adapter.name
                        )}
                      </span>
                    </span>
                    <span className="text-xs text-zinc-400">
                      <StableText k="common.connect" align="end" />
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : isIosBrowser() ? (
            <IosNoWalletGuidance />
          ) : (
            <div className="stack-3 border border-[var(--hair)] bg-[var(--seg-bg)] p-4">
              <div className="text-sm font-medium text-white">
                <StableText k="wallet.noWalletTitle" block />
              </div>
              <p className="text-xs leading-relaxed text-zinc-400">
                <StableText k="wallet.noWalletBody" block />
              </p>
              <div className="grid grid-cols-2 gap-2">
                <a
                  href="https://phantom.app/download"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-10 items-center justify-center gap-1.5 border border-[var(--line)] bg-[var(--card-bg)] px-3 text-xs font-medium text-zinc-100"
                >
                  <StableText k="wallet.installPhantom" align="center" />
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
                <a
                  href="https://solflare.com/download"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-10 items-center justify-center gap-1.5 border border-[var(--line)] bg-[var(--card-bg)] px-3 text-xs font-medium text-zinc-100"
                >
                  <StableText k="wallet.installSolflare" align="center" />
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              </div>
            </div>
          )}

          <div className="border-t border-[var(--hair)] pt-3">
            {isSandbox ? (
              <p className="text-xs leading-relaxed text-zinc-400">
                <StableText k="sandbox.modalSwitchNote" block />
              </p>
            ) : (
              <Link
                href="/markets"
                onClick={() => setOpen(false)}
                className="link-accent inline-flex items-center text-xs"
              >
                <StableText k="wallet.browseReadOnly" />
              </Link>
            )}
          </div>
        </div>
      )}
    </MobileSheet>
  );
}

function MobileFaucetSheet() {
  const [open, setOpen] = useFaucetMenuState();
  const { publicKey } = useWallet();
  const { isReal, isSandbox, hasSavedKey, entering, locked, lastError, clearError, enterSandbox } =
    useGuestSession();
  const { bump } = useRefresh();
  const [state, setState] = useState<
    "idle" | "busy" | "done" | "cooldown" | "solCap" | "unavailable"
  >("idle");
  const clearErrorRef = useRef(clearError);
  clearErrorRef.current = clearError;

  useEffect(() => {
    if (!open) clearErrorRef.current?.();
  }, [open]);

  const claim = async () => {
    if (!publicKey) return;
    setState("busy");
    try {
      const res = await fetch("/api/faucet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ address: publicKey.toBase58() }),
      });
      if (res.ok) {
        setState("done");
        bump();
      } else {
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        setState(
          data.error === "cooldown"
            ? "cooldown"
            : data.error === "daily_sol_cap"
              ? "solCap"
              : "unavailable"
        );
      }
    } catch {
      setState("unavailable");
    }
  };

  const labelKey =
    state === "done"
      ? "help.q2Claimed"
      : state === "cooldown"
        ? "help.q2Cooldown"
        : state === "solCap"
          ? "help.q2SolCap"
          : state === "unavailable"
            ? "help.q2Unavailable"
            : "help.q2Claim";

  return (
    <MobileSheet
      open={open}
      onClose={() => setOpen(false)}
      testId="mobile-faucet-sheet"
      title={<StableText k="nav.faucetTitle" />}
    >
      <div className="stack-3">
        <p className="text-xs leading-relaxed text-zinc-400">
          <StableText k="nav.faucetSub" block />
        </p>

        {!isReal && !isSandbox ? (
          <div className="stack-2.5 border border-[var(--hair)] bg-[var(--seg-bg)] p-3.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-white">
                <StableText k="nav.faucetSandboxTitle" />
              </span>
              <span className="num shrink-0 text-[11px] text-zinc-400">
                <StableText k="nav.faucetSandboxTag" align="end" />
              </span>
            </div>
            <p className="text-xs leading-relaxed text-zinc-400">
              <StableText k="nav.faucetSandboxDesc" block />
            </p>
            <Button
              type="button"
              tone="primary"
              className="h-10 w-full text-xs"
              busy={entering}
              disabled={locked}
              onClick={async () => {
                const ok = await enterSandbox();
                if (ok) setOpen(false);
              }}
            >
              <StableText
                k={hasSavedKey ? "sandbox.resumeAction" : "sandbox.enterAction"}
                align="center"
              />
            </Button>
            {lastError ? (
              <p
                role="alert"
                className="border border-[var(--no)]/45 bg-[var(--no-soft)] px-2.5 py-2 text-xs leading-relaxed text-[var(--no)]"
              >
                {lastError}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="stack-2.5 border border-[var(--hair)] bg-[var(--seg-bg)] p-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-white">
              <StableText k="nav.faucetUsdtTitle" />
            </span>
            <span className="num shrink-0 text-[11px] text-zinc-400">1× / 24h</span>
          </div>
          <p className="text-xs leading-relaxed text-zinc-400">
            <StableText k="nav.faucetUsdtDesc" block />
          </p>
          {publicKey ? (
            <Button
              type="button"
              tone="primary"
              className="h-10 w-full text-xs"
              busy={state === "busy"}
              disabled={state === "busy" || state === "done"}
              onClick={() => void claim()}
            >
              <StableText k={labelKey} align="center" />
            </Button>
          ) : (
            <Button
              type="button"
              tone="secondary"
              className="h-10 w-full text-xs"
              onClick={() => {
                setOpen(false);
                openWalletModal();
              }}
            >
              <StableText k="wallet.connect" align="center" />
            </Button>
          )}
        </div>

        <div className="stack-2.5 border border-[var(--hair)] bg-[var(--seg-bg)] p-3.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-medium text-white">
              <StableText k="nav.faucetSolTitle" />
            </span>
            <span className="shrink-0 text-[11px] text-zinc-400">Gas</span>
          </div>
          <p className="text-xs leading-relaxed text-zinc-400">
            <StableText k="nav.faucetSolDesc" block />
          </p>
          <a
            href="https://faucet.solana.com"
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-10 w-full items-center justify-center gap-1.5 border border-[var(--line)] bg-[var(--card-bg)] px-3 text-xs font-medium text-[var(--ink)]"
          >
            <StableText k="help.q2Sol" align="center" />
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        </div>
      </div>
    </MobileSheet>
  );
}

function MobileSandboxSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const {
    isSandbox,
    sandboxPublicKey,
    balance,
    balanceStale,
    storageAvailable,
    entering,
    txPending,
    locked,
    lastError,
    clearError,
    refillNotice,
    refillSandbox,
    resetSandbox,
    exitSandbox,
  } = useGuestSession();
  const { settings } = useSettings();
  const { hidden: hideBalances } = useBalanceVisibility();
  const t = useT();
  const [confirmReset, setConfirmReset] = useState(false);
  const [quickTarget, setQuickTarget] = useState<MarketView | null>(null);
  const clearErrorRef = useRef(clearError);
  clearErrorRef.current = clearError;

  useEffect(() => {
    if (!open) {
      setConfirmReset(false);
      clearErrorRef.current?.();
      setQuickTarget(null);
      return;
    }
    if (!isSandbox || !settings.programId) return;
    let cancelled = false;
    const params = new URLSearchParams({
      programId: settings.programId,
      section: "live",
      duration: "all",
      page: "1",
      pageSize: "50",
    });
    void fetch(`/api/markets?${params.toString()}`, { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<MarketsPageResponse>) : null))
      .then((json) => {
        if (cancelled) return;
        if (!json || !Array.isArray(json.items)) {
          setQuickTarget(null);
          return;
        }
        const markets = json.items.map(deserializeMarket);
        setQuickTarget(pickSandboxQuickMarket(markets, Math.floor(Date.now() / 1000)));
      })
      .catch(() => {
        if (!cancelled) setQuickTarget(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isSandbox, open, settings.programId]);

  if (!isSandbox || !sandboxPublicKey) return null;

  const addr = sandboxPublicKey.toBase58();
  const usdtText = hideBalances
    ? MASKED_BALANCE
    : balance
      ? formatFixed(balance.usdtAtoms, balance.usdtDecimals, 2)
      : "—";
  const solText = hideBalances
    ? MASKED_BALANCE
    : balance
      ? (balance.solLamports / 1e9).toFixed(4)
      : "—";
  const explorerHref = explorerAccount(addr, settings.cluster);

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      testId="mobile-sandbox-sheet"
      title={<StableText k="sandbox.title" />}
    >
      <div className="stack-3.5">
        <p className="text-xs leading-relaxed text-zinc-400">
          <StableText
            k={storageAvailable ? "sandbox.localKeyNote" : "sandbox.memoryOnlyNote"}
            block
          />
        </p>

        <div className="stack-2.5 border border-[var(--hair)] bg-[var(--seg-bg)] p-3.5">
          <div className="flex items-center justify-between gap-2 text-[11px] uppercase tracking-wider text-zinc-500">
            <StableText k="sandbox.addressLabel" />
            {explorerHref ? (
              <a
                href={explorerHref}
                target="_blank"
                rel="noreferrer"
                className="link-accent inline-flex items-center gap-1 normal-case tracking-normal text-xs"
              >
                <span>Solana Explorer</span>
                <ExternalLink className="h-3 w-3" />
              </a>
            ) : null}
          </div>
          <div className="flex items-center justify-between gap-2">
            <code className="min-w-0 overflow-x-auto whitespace-nowrap font-mono text-xs text-zinc-200">
              {addr}
            </code>
            <CopyText value={addr} label={t("common.copy")} />
          </div>
          <div className="hairline" />
          <div className="flex items-center justify-between text-xs">
            <span className="text-zinc-500">USDT / SOL</span>
            <span className="num font-medium text-white">
              {usdtText} USDT · {solText} SOL
              {balanceStale ? (
                <span className="ml-1.5 text-[11px] text-[var(--warn)]">
                  ({t("freshness.cachedTag")})
                </span>
              ) : null}
            </span>
          </div>
          {balanceStale ? (
            <p role="status" className="text-[11px] leading-relaxed text-[var(--warn)]">
              <StableText k="freshness.staleBalance" block />
            </p>
          ) : null}
        </div>

        {txPending ? (
          <p className="text-xs text-[var(--warn)]">
            <StableText k="sandbox.txLockedHint" block />
          </p>
        ) : null}

        {refillNotice ? (
          <p role="status" className="text-xs text-zinc-200">
            <StableText k={refillNotice} />
          </p>
        ) : null}

        {lastError ? (
          <p
            role="alert"
            className="border border-[var(--no)]/45 bg-[var(--no-soft)] px-2.5 py-2 text-xs leading-relaxed text-[var(--no)]"
          >
            {lastError}
          </p>
        ) : null}

        <div className="stack-2">
          {quickTarget ? (
            <Link
              href={`/markets/${quickTarget.address.toBase58()}`}
              onClick={onClose}
              className="btn-primary inline-flex h-11 w-full items-center justify-center px-4 text-sm font-semibold"
            >
              <StableText k="sandbox.quickJumpLive" align="center" />
            </Link>
          ) : null}
          <Button
            type="button"
            tone={quickTarget ? "secondary" : "primary"}
            className="h-11 w-full text-sm"
            disabled={locked}
            onClick={() => {
              onClose();
              openWalletModal();
            }}
          >
            <StableText k="sandbox.connectReal" align="center" />
          </Button>
          <div className="grid grid-cols-3 gap-2">
            <Button
              type="button"
              tone="secondary"
              className="h-10 px-2 text-xs"
              busy={entering}
              disabled={locked}
              onClick={() => void refillSandbox()}
            >
              <StableText k="sandbox.refillShort" align="center" />
            </Button>
            <Button
              type="button"
              tone="secondary"
              className="h-10 px-2 text-xs"
              disabled={locked}
              onClick={() => setConfirmReset((v) => !v)}
            >
              <StableText k="sandbox.resetBtn" align="center" />
            </Button>
            <Button
              type="button"
              tone="secondary"
              className="h-10 px-2 text-xs"
              disabled={locked}
              onClick={() => {
                onClose();
                exitSandbox();
              }}
            >
              <StableText k="sandbox.exitBtn" align="center" />
            </Button>
          </div>
          {confirmReset ? (
            <div className="stack-2.5 border border-[var(--warn)]/40 bg-[var(--seg-bg)] p-3">
              <p className="text-xs leading-relaxed text-[var(--warn)]">
                <StableText k="sandbox.resetConfirmNote" block />
              </p>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  tone="secondary"
                  className="h-10 px-2 text-xs"
                  disabled={locked}
                  onClick={() => setConfirmReset(false)}
                >
                  <StableText k="common.cancel" align="center" />
                </Button>
                <Button
                  type="button"
                  tone="primary"
                  className="h-10 px-2 text-xs"
                  busy={entering}
                  disabled={locked}
                  onClick={() => {
                    setConfirmReset(false);
                    void resetSandbox();
                  }}
                >
                  <StableText k="sandbox.resetConfirmBtn" align="center" />
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </MobileSheet>
  );
}

function MobileMenuSheet({
  open,
  onClose,
  rpcOk,
}: {
  open: boolean;
  onClose: () => void;
  rpcOk: boolean | null;
}) {
  const { settings, setSettings } = useSettings();
  const { bump } = useRefresh();
  const { push } = useToasts();
  const { mode, hasSavedKey, entering, locked, enterSandbox } = useGuestSession();
  const t = useT();
  const [networkOpen, setNetworkOpen] = useState(false);
  const [draft, setDraft] = useState(settings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(() => {
    if (open) {
      setDraft(settingsRef.current);
    } else {
      setNetworkOpen(false);
    }
  }, [open]);

  const saveSettings = () => {
    try {
      new PublicKey(draft.programId);
      new PublicKey(draft.collateralMint);
    } catch {
      push("err", t("settings.invalidTitle"), t("settings.invalidBody"));
      return;
    }
    setSettings(draft);
    bump();
    setNetworkOpen(false);
    onClose();
  };

  const programHref = explorerAccount(settings.programId, settings.cluster);

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      testId="mobile-menu-sheet"
      title={<StableText k="mobile.menuTitle" />}
    >
      <div className="stack-4">
        <div className="divide-y divide-[var(--hair)] border border-[var(--hair)] bg-[var(--seg-bg)]">
          <Link
            href="/help"
            onClick={onClose}
            className="flex h-12 items-center justify-between px-3.5 text-sm font-medium text-[var(--ink-strong)]"
          >
            <span className="flex items-center gap-2.5">
              <BookOpen className="h-4 w-4 text-[var(--ink-2)]" aria-hidden />
              <StableText k="mobile.navDocs" />
            </span>
            <ChevronRight className="h-4 w-4 text-[var(--ink-3)]" aria-hidden />
          </Link>

          <button
            type="button"
            onClick={() => {
              onClose();
              openFaucetMenu();
            }}
            className="flex h-12 w-full items-center justify-between px-3.5 text-sm font-medium text-[var(--ink-strong)]"
          >
            <span className="flex items-center gap-2.5">
              <Droplets className="h-4 w-4 text-[var(--ink-2)]" aria-hidden />
              <StableText k="mobile.navTestFunds" />
            </span>
            <ChevronRight className="h-4 w-4 text-[var(--ink-3)]" aria-hidden />
          </button>

          <div className="flex h-12 items-center justify-between px-3.5 text-sm">
            <span className="text-[var(--ink-2)]">
              <StableText k="mobile.navAppearance" />
            </span>
            <ThemeToggle />
          </div>

          <div className="flex h-12 items-center justify-between px-3.5 text-sm">
            <span className="text-[var(--ink-2)]">
              <StableText k="mobile.navLanguage" />
            </span>
            <LangSwitch />
          </div>
        </div>

        {mode === "none" ? (
          <Button
            type="button"
            tone="primary"
            className="h-11 w-full text-sm"
            busy={entering}
            disabled={locked}
            onClick={async () => {
              const ok = await enterSandbox();
              if (ok) onClose();
            }}
          >
            <StableText
              k={hasSavedKey ? "sandbox.resumeAction" : "sandbox.enterAction"}
              align="center"
            />
          </Button>
        ) : null}

        <div className="border border-[var(--hair)] bg-[var(--seg-bg)]">
          <button
            type="button"
            onClick={() => setNetworkOpen((v) => !v)}
            aria-expanded={networkOpen}
            className="flex h-12 w-full items-center justify-between px-3.5 text-sm"
          >
            <span className="flex items-center gap-2 font-medium text-[var(--ink-strong)]">
              <span
                className={cx(
                  "h-2 w-2 rounded-full",
                  rpcOk ? "live-dot bg-[var(--yes)]" : rpcOk === false ? "bg-[var(--no)]" : "bg-zinc-500"
                )}
              />
              <StableText k="mobile.navNetwork" />
            </span>
            <span className="flex items-center gap-1.5 text-xs text-[var(--ink-2)]">
              <StableText k={clusterKey(settings.cluster)} align="end" />
              <ChevronDown
                className={cx("h-4 w-4 transition-transform", networkOpen && "rotate-180")}
                aria-hidden
              />
            </span>
          </button>

          {networkOpen ? (
            <div className="stack-3 border-t border-[var(--hair)] p-3.5">
              <p className="text-xs text-zinc-400">{t("settings.hint")}</p>
              <Field label={t("settings.rpc")}>
                <TextInput
                  value={draft.rpcUrl}
                  onChange={(e) => setDraft({ ...draft, rpcUrl: e.target.value })}
                  className="text-base"
                />
              </Field>
              <Field label={t("settings.network")}>
                <select
                  className="field h-11 w-full border border-zinc-700 px-3 text-base text-white outline-none"
                  value={draft.cluster}
                  onChange={(e) => setDraft({ ...draft, cluster: e.target.value as ClusterName })}
                >
                  <option value="localnet">{t("cluster.local")}</option>
                  <option value="devnet">{t("cluster.devnet")}</option>
                  <option value="testnet">{t("cluster.testnet")}</option>
                  <option value="mainnet-beta">{t("cluster.mainnet")}</option>
                </select>
              </Field>
              <Field label={t("settings.programId")}>
                <TextInput
                  value={draft.programId}
                  onChange={(e) => setDraft({ ...draft, programId: e.target.value })}
                  className="text-base"
                />
              </Field>
              <Field label={t("settings.settlementToken")} hint={t("settings.settlementHint")}>
                <TextInput
                  value={draft.collateralMint}
                  onChange={(e) => setDraft({ ...draft, collateralMint: e.target.value })}
                  className="text-base"
                />
              </Field>
              <div className="grid grid-cols-2 gap-2 pt-1">
                <Button
                  type="button"
                  tone="secondary"
                  className="h-10"
                  onClick={() =>
                    setDraft({
                      rpcUrl: DEFAULT_RPC,
                      cluster: DEFAULT_CLUSTER as ClusterName,
                      programId: DEFAULT_PROGRAM_ID,
                      collateralMint: DEFAULT_COLLATERAL_MINT,
                    })
                  }
                >
                  {t("common.reset")}
                </Button>
                <Button type="button" className="h-10" onClick={saveSettings}>
                  {t("common.save")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        <div className="stack-1.5 border-t border-[var(--hair)] pt-3 text-xs text-zinc-500">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <span className="font-medium text-zinc-300">{t("brand.name")}</span>
            {programHref ? (
              <a href={programHref} target="_blank" rel="noreferrer" className="link-accent font-mono">
                <StableText k="footer.program" /> {shorten(settings.programId, 4, 4)}
              </a>
            ) : (
              <span className="font-mono">
                <StableText k="footer.program" /> {shorten(settings.programId, 4, 4)}
              </span>
            )}
            <a href={GITHUB_REPO} target="_blank" rel="noreferrer" className="link-accent">
              <StableText k="footer.github" />
            </a>
          </div>
          <div>
            <StableText k="footer.disclaimer" />
          </div>
        </div>
      </div>
    </MobileSheet>
  );
}

const MOBILE_TABS = [
  { href: "/", key: "mobile.tabHome" as const, icon: Home, match: (p: string) => p === "/" },
  {
    href: "/markets",
    key: "mobile.tabMarkets" as const,
    icon: BarChart3,
    match: (p: string) => p.startsWith("/markets"),
  },
  {
    href: "/create",
    key: "mobile.tabCreate" as const,
    icon: PlusSquare,
    match: (p: string) => p.startsWith("/create"),
  },
  {
    href: "/me",
    key: "mobile.tabMe" as const,
    icon: Wallet,
    match: (p: string) => p.startsWith("/me"),
  },
];

export function MobileShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() || "/";
  const { connection } = useConnection();
  const { publicKey, connected } = useWallet();
  const { settings } = useSettings();
  const { mode, balance, balanceStale, locked } = useGuestSession();
  const { hidden: hideBalances } = useBalanceVisibility();
  const t = useT();
  const [rpcOk, setRpcOk] = useState<boolean | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [sandboxOpen, setSandboxOpen] = useState(false);

  const isDetailRoute = isMarketDetailPathname(pathname);

  useEffect(() => {
    setMenuOpen(false);
    setSandboxOpen(false);
    if (typeof window === "undefined" || window.location.hash) return;
    const frame = requestAnimationFrame(() =>
      window.scrollTo({ top: 0, left: 0, behavior: "instant" })
    );
    return () => cancelAnimationFrame(frame);
  }, [pathname]);

  useEffect(() => {
    let alive = true;
    connection
      .getEpochInfo()
      .then(() => alive && setRpcOk(true))
      .catch(() => alive && setRpcOk(false));
    return () => {
      alive = false;
    };
  }, [connection, settings.rpcUrl]);

  const sandboxUsdt = hideBalances
    ? MASKED_BALANCE
    : balance
      ? formatFixed(balance.usdtAtoms, balance.usdtDecimals, 1)
      : "—";

  return (
    <div className="m-shell relative min-h-dvh" data-mobile-shell="true">
      <header className="app-header m-topbar sticky top-0 z-40">
        <div className="flex h-[52px] items-center justify-between gap-2 px-3.5">
          <Link
            href="/"
            className="header-brand flex shrink-0 items-center gap-2 text-[var(--ink-strong)]"
          >
            <PulseAreaMark size={22} />
            <span className="brand-word font-display text-lg font-semibold">
              {t("brand.name")}
            </span>
          </Link>

          <div className="flex min-w-0 items-center justify-end gap-1.5">
            {mode === "sandbox" ? (
              <button
                type="button"
                data-testid="mobile-sandbox-pill"
                onClick={() => setSandboxOpen(true)}
                className="inline-flex h-8 max-w-[11rem] items-center gap-1.5 border border-[var(--line)] bg-[var(--seg-bg)] px-2.5 text-xs text-[var(--ink-strong)] active:bg-[var(--seg-thumb)]"
              >
                <span
                  className={cx(
                    "h-1.5 w-1.5 shrink-0 rounded-full",
                    locked || balanceStale ? "live-dot bg-[var(--warn)]" : "bg-[var(--yes)]"
                  )}
                />
                <span className="num truncate">
                  {t("mobile.sandboxShort")} · {sandboxUsdt}
                </span>
                <ChevronDown className="h-3 w-3 shrink-0 text-zinc-400" aria-hidden />
              </button>
            ) : connected && publicKey ? (
              <button
                type="button"
                data-testid="mobile-wallet-pill"
                onClick={() => openWalletModal()}
                className="inline-flex h-8 items-center gap-1.5 border border-[var(--line)] bg-[var(--seg-bg)] px-2.5 font-mono text-xs text-[var(--ink-strong)] active:bg-[var(--seg-thumb)]"
              >
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--yes)]" />
                <span>{shorten(publicKey.toBase58(), 4, 3)}</span>
              </button>
            ) : (
              <Button
                type="button"
                data-testid="mobile-connect-btn"
                onClick={() => {
                  openWalletModal();
                }}
                className="h-8 px-3 text-xs"
              >
                <StableText k="wallet.connect" align="center" />
              </Button>
            )}

            <button
              type="button"
              data-testid="mobile-menu-btn"
              aria-label={t("nav.menu")}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(true)}
              className="relative grid h-8 w-8 shrink-0 place-items-center border border-[var(--hair)] bg-[var(--seg-bg)] text-[var(--ink)] active:bg-[var(--seg-thumb)]"
            >
              <SlidersHorizontal className="h-4 w-4" aria-hidden />
              <span
                className={cx(
                  "absolute right-1 top-1 h-1.5 w-1.5 rounded-full",
                  rpcOk ? "bg-[var(--yes)]" : rpcOk === false ? "bg-[var(--no)]" : "bg-zinc-500"
                )}
              />
            </button>
          </div>
        </div>
      </header>

      <main
        className={cx(
          "m-main relative z-10 mx-auto w-full px-3.5 pt-3.5",
          isDetailRoute ? "m-main-detail" : "m-main-tabbed"
        )}
      >
        {children}
      </main>

      {!isDetailRoute ? (
        <nav
          aria-label={t("nav.menu")}
          data-testid="mobile-bottom-nav"
          className="m-bottom-nav fixed inset-x-0 bottom-0 z-40 border-t border-[var(--hair)]"
        >
          <div className="grid grid-cols-4">
            {MOBILE_TABS.map((tab) => {
              const Icon = tab.icon;
              const active = tab.match(pathname);
              return (
                <Link
                  key={tab.href}
                  href={tab.href}
                  aria-current={active ? "page" : undefined}
                  className={cx(
                    "relative flex h-[54px] flex-col items-center justify-center gap-1 text-[11px] transition-colors",
                    active
                      ? "font-semibold text-[var(--ink-strong)]"
                      : "text-[var(--ink-3)] active:text-[var(--ink)]"
                  )}
                >
                  {active ? (
                    <span
                      aria-hidden="true"
                      className="absolute inset-x-4 top-0 h-[2px] bg-[var(--accent)]"
                    />
                  ) : null}
                  <Icon className="h-[18px] w-[18px]" strokeWidth={active ? 2.2 : 1.75} aria-hidden />
                  <span className="leading-none">{t(tab.key)}</span>
                </Link>
              );
            })}
          </div>
        </nav>
      ) : null}

      <MobileWalletSheet />
      <MobileFaucetSheet />
      <MobileSandboxSheet open={sandboxOpen} onClose={() => setSandboxOpen(false)} />
      <MobileMenuSheet open={menuOpen} onClose={() => setMenuOpen(false)} rpcOk={rpcOk} />
    </div>
  );
}
