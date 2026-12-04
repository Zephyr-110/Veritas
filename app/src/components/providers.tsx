"use client";

import "@/polyfill";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import type { Adapter } from "@solana/wallet-adapter-base";
import { ConnectionProvider, WalletProvider, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, X } from "lucide-react";
import { Buffer } from "buffer";
import {
  DEFAULT_CLUSTER,
  DEFAULT_COLLATERAL_MINT,
  DEFAULT_PROGRAM_ID,
  DEFAULT_RPC,
  STORAGE_KEY,
} from "@/lib/constants";
import { recordNavigation } from "@/lib/nav-history";
import {
  autoConnectMobileWallet,
  createAndroidWallets,
  isAndroidBrowser,
  markUserWalletSelect,
} from "@/lib/mwa";
import {
  PHANTOM_DEEPLINK_WALLET_NAME,
  PhantomDeeplinkError,
  PhantomDeeplinkWalletAdapter,
  broadcastPhantomDeeplinkTransaction,
  buildPhantomCallbackError,
  confirmPhantomDeeplinkSignature,
  consumePendingPhantomAction,
  extractPhantomCallbackParams,
  hasStoredPhantomDeeplinkSession,
  markSkipNextDeeplinkConnectDiag,
  parsePhantomConnectCallback,
  parsePhantomSignTransactionCallback,
  phantomClusterForCluster,
  readPhantomDeeplinkKeypair,
  readPhantomDeeplinkSession,
  savePhantomDeeplinkSession,
  startPhantomDeeplinkConnect,
  stripPhantomCallbackParams,
  subscribePhantomDeeplinkSession,
} from "@/lib/phantom-deeplink";
import { explorerTx, shorten } from "@/lib/format";
import { consumeIntro } from "@/lib/intro";
import { parsePubkey } from "@/lib/program";
import { isMarketDetailPathname } from "@/lib/viewport";
import type { AppSettings, ClusterName, ToastItem, ToastKind, ToastRecovery } from "@/lib/types";
import { LocaleProvider, useT } from "@/i18n/provider";
import { reportClientDiag, reportClientDiagOnce } from "@/lib/client-diag";
import {
  formatRawSigningError,
  formatSigningErrorDetail,
  formatWalletErrorDetail,
  logTxErrorOnce,
  parseTxError,
} from "@/lib/errors";
import { getLocale, hasKey, t as translateStore, type Vars } from "@/i18n/store";
import { markTxRefresh } from "@/hooks/use-markets";
import { GuestSessionProvider } from "./guest-session";
import { ViewportProvider, useIsMobile } from "./viewport";

if (typeof window !== "undefined") {
  (window as Window & { Buffer: typeof Buffer }).Buffer = window.Buffer || Buffer;
}

export const LEGACY_DEFAULT_RPC = "https://api.devnet.solana.com";

const CONNECTION_CONFIG = { commitment: "confirmed" as const };

const fallbackSettings: AppSettings = {
  rpcUrl: DEFAULT_RPC,
  cluster: DEFAULT_CLUSTER as ClusterName,
  programId: DEFAULT_PROGRAM_ID,
  collateralMint: DEFAULT_COLLATERAL_MINT,
};

function normalizeRpcUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function sanitizeSettings(
  raw: Partial<AppSettings> | null | undefined,
  fallback: AppSettings = fallbackSettings
): AppSettings {
  const merged = { ...fallback, ...(raw ?? {}) };
  if (!parsePubkey(merged.programId)) merged.programId = fallback.programId;
  if (!parsePubkey(merged.collateralMint)) merged.collateralMint = fallback.collateralMint;
  if (!merged.rpcUrl || (!/^https?:\/\//i.test(merged.rpcUrl) && merged.rpcUrl !== "http://127.0.0.1:8899")) {
    if (!merged.rpcUrl) merged.rpcUrl = fallback.rpcUrl;
  }
  if (!["localnet", "devnet", "testnet", "mainnet-beta"].includes(merged.cluster)) {
    merged.cluster = fallback.cluster;
  }
  return merged;
}

export function loadSettings(defaultRpc: string = DEFAULT_RPC): AppSettings {
  const fallback: AppSettings = { ...fallbackSettings, rpcUrl: defaultRpc };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    const clean = sanitizeSettings(parsed, fallback);
    const legacyNorm = normalizeRpcUrl(LEGACY_DEFAULT_RPC);
    const defaultNorm = normalizeRpcUrl(defaultRpc);
    if (
      typeof parsed?.rpcUrl === "string" &&
      normalizeRpcUrl(parsed.rpcUrl) === legacyNorm &&
      defaultNorm &&
      defaultNorm !== legacyNorm
    ) {
      const migrated: AppSettings = { ...clean, rpcUrl: defaultRpc };
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
      } catch {
        /* storage unavailable */
      }
      return migrated;
    }
    return clean;
  } catch {
    return fallback;
  }
}

type SettingsCtx = {
  settings: AppSettings;
  setSettings: (next: AppSettings) => void;
};

export const DEFAULT_TOAST_MS = 5200;
export const DEFAULT_ERR_TOAST_MS = 6500;
export const MAX_ERR_TOAST_MS = 10_000;

export type ToastOptions = {
  sticky?: boolean;
  durationMs?: number;
  marketAddress?: string;
  action?: string;
  recovery?: ToastRecovery;
};

export type ToastPatch = {
  kind?: ToastKind;
  title?: string;
  detail?: string;
  href?: string;
  sticky?: boolean;
  durationMs?: number;
  marketAddress?: string;
  action?: string;
  recovery?: ToastRecovery;
};

type ToastCtx = {
  toasts: ToastItem[];
  push: (
    kind: ToastKind,
    title: string,
    detail?: string,
    href?: string,
    opts?: ToastOptions
  ) => number;
  update: (id: number, patch: ToastPatch) => void;
  dismiss: (id: number) => void;
  clearMarketErrors: (marketAddress: string, action?: string) => void;
};

type ToastActions = Omit<ToastCtx, "toasts">;

type RefreshCtx = {
  nonce: number;
  bump: () => void;
};

const SettingsContext = createContext<SettingsCtx | null>(null);
const ToastContext = createContext<ToastCtx | null>(null);
const ToastActionsContext = createContext<ToastActions | null>(null);
const RefreshContext = createContext<RefreshCtx | null>(null);

export function useSettings(): SettingsCtx {
  const ctx = useContext(SettingsContext);
  if (!ctx) return { settings: fallbackSettings, setSettings: () => {} };
  return ctx;
}

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function NavHistoryTracker() {
  const pathname = usePathname();
  useIsomorphicLayoutEffect(() => {
    if (!pathname) return;
    if (pathname !== "/") consumeIntro();
  }, [pathname]);
  useEffect(() => {
    if (!pathname) return;
    const search = typeof window !== "undefined" ? window.location.search : "";
    recordNavigation(pathname, search);
  }, [pathname]);
  return null;
}

export function useToasts(): ToastCtx {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error("useToasts must be used inside Providers");
  return ctx;
}

export function useRefresh(): RefreshCtx {
  const ctx = useContext(RefreshContext);
  if (!ctx) throw new Error("useRefresh must be used inside Providers");
  return ctx;
}

function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const t = useT();
  const toastTimersRef = useRef<Map<number, number>>(new Map());
  const nextToastIdRef = useRef(1);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      timers.forEach((timerId) => window.clearTimeout(timerId));
      timers.clear();
    };
  }, []);

  const clearToastTimer = useCallback((id: number) => {
    const existing = toastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      toastTimersRef.current.delete(id);
    }
  }, []);

  const scheduleToastDismiss = useCallback(
    (id: number, durationMs = DEFAULT_TOAST_MS) => {
      clearToastTimer(id);
      const timerId = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, durationMs);
      toastTimersRef.current.set(id, timerId);
    },
    [clearToastTimer]
  );

  const boundedErrorDuration = useCallback((durationMs?: number) => {
    const raw = durationMs ?? DEFAULT_ERR_TOAST_MS;
    if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_ERR_TOAST_MS;
    return Math.min(raw, MAX_ERR_TOAST_MS);
  }, []);

  const clearMarketErrors = useCallback(
    (marketAddress: string, action?: string) => {
      if (!marketAddress) return;
      setToasts((prev) => {
        let changed = false;
        const next = prev.filter((item) => {
          const match =
            item.kind === "err" &&
            item.marketAddress === marketAddress &&
            (action === undefined || item.action === action);
          if (match) {
            clearToastTimer(item.id);
            changed = true;
            return false;
          }
          return true;
        });
        return changed ? next : prev;
      });
    },
    [clearToastTimer]
  );

  const resolveDetail = useCallback(
    (detail?: string) => {
      if (!detail) return undefined;
      return hasKey(detail) ? t(detail) : detail;
    },
    [t]
  );

  const push = useCallback(
    (
      kind: ToastKind,
      title: string,
      detail?: string,
      href?: string,
      opts?: ToastOptions
    ): number => {
      const id = Date.now() * 1000 + (nextToastIdRef.current++ % 1000);
      const safeDetail = resolveDetail(detail);
      const marketAddress = opts?.marketAddress;
      const action = opts?.action;
      const recovery = opts?.recovery;
      setToasts((prev) => {
        const base =
          kind === "ok" && marketAddress
            ? prev.filter((item) => {
                const staleErr =
                  item.kind === "err" &&
                  item.marketAddress === marketAddress &&
                  (action === undefined || item.action === action);
                if (staleErr) clearToastTimer(item.id);
                return !staleErr;
              })
            : prev;
        return [
          ...base.slice(-4),
          {
            id,
            kind,
            title,
            detail: safeDetail,
            href,
            marketAddress,
            action,
            ...(recovery ? { recovery } : {}),
          },
        ];
      });
      if (recovery) {
        if (typeof opts?.durationMs === "number" && Number.isFinite(opts.durationMs) && opts.durationMs > 0) {
          scheduleToastDismiss(id, opts.durationMs);
        }
      } else if (kind === "err") {
        scheduleToastDismiss(id, boundedErrorDuration(opts?.durationMs));
      } else if (!opts?.sticky) {
        scheduleToastDismiss(id, opts?.durationMs ?? DEFAULT_TOAST_MS);
      }
      return id;
    },
    [boundedErrorDuration, clearToastTimer, resolveDetail, scheduleToastDismiss]
  );

  const update = useCallback(
    (id: number, patch: ToastPatch) => {
      let resolvedKind: ToastKind | undefined = patch.kind;
      let resolvedRecovery: ToastRecovery | undefined = patch.recovery;
      setToasts((prev) => {
        const current = prev.find((item) => item.id === id);
        if (!current) return prev;
        const nextKind = patch.kind ?? current.kind;
        resolvedKind = nextKind;
        const nextMarket = "marketAddress" in patch ? patch.marketAddress : current.marketAddress;
        const nextAction = "action" in patch ? patch.action : current.action;
        const nextRecovery = "recovery" in patch ? patch.recovery : current.recovery;
        resolvedRecovery = nextRecovery;
        const nextItem: ToastItem = {
          ...current,
          kind: nextKind,
          title: patch.title ?? current.title,
          detail: "detail" in patch ? resolveDetail(patch.detail) : current.detail,
          href: "href" in patch ? patch.href : current.href,
          marketAddress: nextMarket,
          action: nextAction,
          recovery: nextRecovery,
        };
        const out: ToastItem[] = [];
        for (const item of prev) {
          if (item.id === id) {
            out.push(nextItem);
            continue;
          }
          if (
            nextKind === "ok" &&
            nextMarket &&
            item.kind === "err" &&
            item.marketAddress === nextMarket &&
            (nextAction === undefined || item.action === nextAction)
          ) {
            clearToastTimer(item.id);
            continue;
          }
          out.push(item);
        }
        return out;
      });
      if (resolvedRecovery) {
        if (typeof patch.durationMs === "number" && Number.isFinite(patch.durationMs) && patch.durationMs > 0) {
          scheduleToastDismiss(id, patch.durationMs);
        } else {
          clearToastTimer(id);
        }
      } else if (resolvedKind === "err") {
        scheduleToastDismiss(id, boundedErrorDuration(patch.durationMs));
      } else if (patch.sticky) {
        clearToastTimer(id);
      } else {
        scheduleToastDismiss(id, patch.durationMs ?? DEFAULT_TOAST_MS);
      }
    },
    [boundedErrorDuration, clearToastTimer, resolveDetail, scheduleToastDismiss]
  );

  const dismiss = useCallback(
    (id: number) => {
      clearToastTimer(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    },
    [clearToastTimer]
  );

  const actionsValue = useMemo<ToastActions>(
    () => ({ push, update, dismiss, clearMarketErrors }),
    [push, update, dismiss, clearMarketErrors]
  );

  const toastValue = useMemo<ToastCtx>(
    () => ({ toasts, push, update, dismiss, clearMarketErrors }),
    [toasts, push, update, dismiss, clearMarketErrors]
  );

  return (
    <ToastActionsContext.Provider value={actionsValue}>
      <ToastContext.Provider value={toastValue}>
        {children}
        <ToastViewport toasts={toasts} dismiss={dismiss} />
      </ToastContext.Provider>
    </ToastActionsContext.Provider>
  );
}

function RefreshProvider({ children }: { children: ReactNode }) {
  const [nonce, setNonce] = useState(0);
  const queryClient = useQueryClient();
  const refreshTimersRef = useRef<number[]>([]);

  useEffect(() => {
    const refreshTimers = refreshTimersRef;
    return () => {
      refreshTimers.current.forEach((timerId) => window.clearTimeout(timerId));
      refreshTimers.current = [];
    };
  }, []);

  const bump = useCallback(() => {
    refreshTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
    refreshTimersRef.current = [];
    const invalidatePostTx = (initial: boolean) => {
      markTxRefresh(initial);
      void queryClient.invalidateQueries({ queryKey: ["market"], refetchType: "all" });
      void queryClient.invalidateQueries({ queryKey: ["position"], refetchType: "all" });
      void queryClient.invalidateQueries({
        queryKey: ["positions"],
        refetchType: initial ? "all" : "active",
      });
      void queryClient.invalidateQueries({ queryKey: ["redemptions"], refetchType: "all" });
      void queryClient.invalidateQueries({ queryKey: ["sandbox-balance"], refetchType: "all" });
      void queryClient.invalidateQueries({ queryKey: ["wallet-balance"], refetchType: "all" });
      void queryClient.invalidateQueries({ queryKey: ["ruling-db"], refetchType: "all" });
      void queryClient.invalidateQueries({ queryKey: ["ruling"], refetchType: "all" });
      if (initial) {
        void queryClient.invalidateQueries({ queryKey: ["markets"], refetchType: "all" });
        void queryClient.invalidateQueries({ queryKey: ["visible-vaults"] });
      }
    };
    setNonce((n) => n + 1);
    invalidatePostTx(true);
    for (const delayMs of [1500, 4000, 8000]) {
      const id = window.setTimeout(() => invalidatePostTx(false), delayMs);
      refreshTimersRef.current.push(id);
    }
  }, [queryClient]);

  const refreshValue = useMemo<RefreshCtx>(() => ({ nonce, bump }), [nonce, bump]);

  return <RefreshContext.Provider value={refreshValue}>{children}</RefreshContext.Provider>;
}

function PhantomDeeplinkController() {
  const { connection } = useConnection();
  const walletCtx = useWallet();
  const { wallet, wallets = [], connected, connecting, select, connect } = walletCtx;
  const { settings } = useSettings();
  const toastActions = useContext(ToastActionsContext);
  const { bump } = useRefresh();

  const [pendingAutoActivate, setPendingAutoActivate] = useState(false);

  const translateLive = useCallback(
    (key: string, vars?: Vars) => translateStore(key, vars, getLocale()),
    []
  );

  const latestRef = useRef({
    connection,
    settings,
    toastActions,
    bump,
    t: translateLive,
  });
  latestRef.current = { connection, settings, toastActions, bump, t: translateLive };

  useEffect(() => {
    if (typeof window === "undefined" || !window.location?.href) return;
    const rawHref = window.location.href;
    const cb = extractPhantomCallbackParams(rawHref);
    if (!cb) return;

    // Immediately clean all Phantom callback params from URL (both success and error)
    const cleanedUrl = stripPhantomCallbackParams(rawHref);
    if (cleanedUrl !== rawHref && typeof window.history?.replaceState === "function") {
      try {
        window.history.replaceState(window.history.state, "", cleanedUrl);
      } catch {
        /* ignore history replace errors */
      }
    }

    const pending = consumePendingPhantomAction();
    const { settings: curSettings, toastActions: curToast, t: curT } = latestRef.current;
    const cluster = pending?.cluster ?? phantomClusterForCluster(curSettings.cluster);

    if (cb.kind === "error") {
      const isConnectErr =
        pending?.kind === "connect" ||
        (pending?.kind !== "signTransaction" && !hasStoredPhantomDeeplinkSession());
      const err = buildPhantomCallbackError(cb.errorCode, cb.errorMessage, isConnectErr);
      const raw = formatRawSigningError(err);

      if (isConnectErr) {
        logTxErrorOnce("phantom.deeplink.connect", err);
        reportClientDiagOnce(err, {
          event: "connect_err",
          action: "phantom.deeplink.connect",
          classifiedAs: parseTxError(err),
          detail: raw ? `${raw} | via=deeplink,cluster=${cluster}` : `via=deeplink,cluster=${cluster}`,
        });
        curToast?.push("err", curT("errors.wallet"), formatWalletErrorDetail(err, curT));
      } else {
        if (hasStoredPhantomDeeplinkSession()) {
          setPendingAutoActivate(true);
        }
        const label =
          pending && pending.kind === "signTransaction" ? pending.label : curT("errors.wallet");
        const action =
          pending && pending.kind === "signTransaction"
            ? pending.action ?? pending.label
            : "phantom.deeplink.signTransaction";
        const marketAddress =
          pending && pending.kind === "signTransaction" ? pending.marketAddress : undefined;
        logTxErrorOnce(action, err);
        reportClientDiagOnce(err, {
          event: "sign_err",
          action,
          classifiedAs: parseTxError(err),
          detail: raw ? `${raw} | via=deeplink,cluster=${cluster}` : `via=deeplink,cluster=${cluster}`,
        });
        curToast?.push(
          "err",
          curT("tx.failed", { label }),
          formatSigningErrorDetail(err, curT),
          undefined,
          { marketAddress, action }
        );
      }
      return;
    }

    if (cb.kind === "connect") {
      try {
        const keypair = readPhantomDeeplinkKeypair();
        if (!keypair) {
          throw new PhantomDeeplinkError("Missing local dApp encryption keypair for Phantom deep link", {
            code: "MISSING_KEYPAIR",
          });
        }
        const parsed = parsePhantomConnectCallback(
          {
            phantomEncryptionPublicKey: cb.phantomEncryptionPublicKey,
            nonce: cb.nonce,
            data: cb.data,
          },
          keypair.secretKey
        );
        savePhantomDeeplinkSession({
          version: 1,
          publicKey: parsed.publicKey,
          session: parsed.session,
          phantomEncryptionPublicKey: cb.phantomEncryptionPublicKey,
          cluster,
          connectedAt: Date.now(),
        });
        setPendingAutoActivate(true);
        reportClientDiag({
          event: "connect_ok",
          action: "phantom.deeplink.connect",
          detail: `via=deeplink,cluster=${cluster},restored=0`,
        });
        curToast?.push(
          "ok",
          curT("mwa.phantomDeeplinkConnected"),
          shorten(parsed.publicKey, 4, 4)
        );
      } catch (err) {
        logTxErrorOnce("phantom.deeplink.connect", err);
        const raw = formatRawSigningError(err);
        reportClientDiagOnce(err, {
          event: "connect_err",
          action: "phantom.deeplink.connect",
          classifiedAs: parseTxError(err),
          detail: raw ? `${raw} | via=deeplink,cluster=${cluster}` : `via=deeplink,cluster=${cluster}`,
        });
        curToast?.push("err", curT("errors.wallet"), formatWalletErrorDetail(err, curT));
      }
      return;
    }

    // Encrypted method callback (signTransaction)
    if (hasStoredPhantomDeeplinkSession()) {
      setPendingAutoActivate(true);
    }

    const signPending = pending && pending.kind === "signTransaction" ? pending : null;
    const label = signPending?.label ?? curT("state.confirming");
    const action = signPending?.action ?? signPending?.label ?? "phantom.deeplink.signTransaction";
    const toastMeta = {
      marketAddress: signPending?.marketAddress,
      action: signPending?.action,
    };

    let rawTransaction: Uint8Array;
    try {
      const session = readPhantomDeeplinkSession();
      const keypair = readPhantomDeeplinkKeypair();
      if (!session || !keypair) {
        throw new PhantomDeeplinkError("Missing Phantom deep link session — reconnect and retry", {
          code: "MISSING_SESSION",
        });
      }
      const parsed = parsePhantomSignTransactionCallback(
        { nonce: cb.nonce, data: cb.data },
        session.phantomEncryptionPublicKey,
        keypair.secretKey
      );
      rawTransaction = parsed.rawTransaction;
    } catch (err) {
      logTxErrorOnce(action, err);
      const raw = formatRawSigningError(err);
      reportClientDiagOnce(err, {
        event: "sign_err",
        action,
        classifiedAs: parseTxError(err),
        detail: raw ? `${raw} | via=deeplink,cluster=${cluster}` : `via=deeplink,cluster=${cluster}`,
      });
      curToast?.push(
        "err",
        curT("tx.failed", { label }),
        formatSigningErrorDetail(err, curT),
        undefined,
        toastMeta
      );
      return;
    }

    const confirmingId = curToast?.push(
      "info",
      label,
      curT("mwa.phantomDeeplinkConfirming"),
      undefined,
      { ...toastMeta, sticky: true }
    );

    void (async () => {
      const signature = await broadcastPhantomDeeplinkTransaction(
        latestRef.current.connection,
        rawTransaction
      );
      await confirmPhantomDeeplinkSignature(latestRef.current.connection, {
        signature,
        blockhash: signPending?.blockhash,
        lastValidBlockHeight: signPending?.lastValidBlockHeight,
      });
      return signature;
    })().then(
      (signature) => {
        const { settings: s, toastActions: ta, bump: b, t: tr } = latestRef.current;
        const link = explorerTx(signature, s.cluster);
        if (confirmingId != null && ta) {
          ta.update(confirmingId, {
            kind: "ok",
            title: label,
            detail: link ? tr("tx.view") : tr("tx.confirmed"),
            href: link ?? undefined,
            sticky: false,
            ...toastMeta,
          });
        } else {
          ta?.push(
            "ok",
            label,
            link ? tr("tx.view") : tr("tx.confirmed"),
            link ?? undefined,
            toastMeta
          );
        }
        b();
        reportClientDiag({
          event: "sign_ok",
          action,
          detail: `via=deeplink,cluster=${cluster}`,
        });
        if (signPending?.redirectOnConfirmPath && typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("veritas:phantom-tx-confirmed", {
              detail: {
                redirectPath: signPending.redirectOnConfirmPath,
                signature,
              },
            })
          );
        }
      },
      (confirmErr) => {
        const { toastActions: ta, t: tr } = latestRef.current;
        logTxErrorOnce(action, confirmErr);
        const raw = formatRawSigningError(confirmErr);
        reportClientDiagOnce(confirmErr, {
          event: "sign_err",
          action,
          classifiedAs: parseTxError(confirmErr),
          detail: raw ? `${raw} | via=deeplink,cluster=${cluster}` : `via=deeplink,cluster=${cluster}`,
        });
        const errTitle = tr("tx.failed", { label });
        const errDetail = formatSigningErrorDetail(confirmErr, tr);
        if (confirmingId != null && ta) {
          ta.update(confirmingId, {
            kind: "err",
            title: errTitle,
            detail: errDetail,
            href: undefined,
            sticky: false,
            ...toastMeta,
          });
        } else {
          ta?.push("err", errTitle, errDetail, undefined, toastMeta);
        }
      }
    );
    // Intentionally run once on mount to process return-redirect URL params without StrictMode cancellation.
  }, []);

  useEffect(() => {
    if (!pendingAutoActivate) return;
    if (connected && wallet?.adapter?.name === PHANTOM_DEEPLINK_WALLET_NAME) {
      setPendingAutoActivate(false);
      return;
    }
    const entry = wallets.find((w) => w.adapter.name === PHANTOM_DEEPLINK_WALLET_NAME);
    if (!entry) return;
    if (wallet?.adapter?.name === PHANTOM_DEEPLINK_WALLET_NAME) {
      if (!connecting && typeof connect === "function") {
        markSkipNextDeeplinkConnectDiag();
        setPendingAutoActivate(false);
        void connect().catch(() => {});
      }
      return;
    }
    if (typeof select === "function") {
      markSkipNextDeeplinkConnectDiag();
      markUserWalletSelect();
      setPendingAutoActivate(false);
      select(PHANTOM_DEEPLINK_WALLET_NAME);
    }
  }, [pendingAutoActivate, wallets, wallet, connected, connecting, select, connect]);

  return null;
}

function SettingsInner({ children }: { children: ReactNode }) {
  const [settings, setSettingsState] = useState<AppSettings>(fallbackSettings);
  const toastActions = useContext(ToastActionsContext);
  const t = useT();

  useEffect(() => {
    const loaded = loadSettings();
    setSettingsState((prev) =>
      prev.rpcUrl === loaded.rpcUrl &&
      prev.cluster === loaded.cluster &&
      prev.programId === loaded.programId &&
      prev.collateralMint === loaded.collateralMint
        ? prev
        : loaded
    );
  }, []);

  const setSettings = useCallback((next: AppSettings) => {
    const clean = sanitizeSettings(next);
    setSettingsState(clean);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
    } catch {
      /* storage unavailable */
    }
  }, []);

  const settingsValue = useMemo<SettingsCtx>(
    () => ({ settings, setSettings }),
    [settings, setSettings]
  );

  const mwaWallets = useMemo(
    () => createAndroidWallets(settings.cluster),
    [settings.cluster]
  );

  const [hasDeeplinkSession, setHasDeeplinkSession] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return isAndroidBrowser(window.navigator?.userAgent ?? "") && hasStoredPhantomDeeplinkSession();
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const sync = () => {
      const next =
        isAndroidBrowser(window.navigator?.userAgent ?? "") && hasStoredPhantomDeeplinkSession();
      setHasDeeplinkSession((prev) => (prev === next ? prev : next));
    };
    sync();
    return subscribePhantomDeeplinkSession(sync);
  }, []);

  const deeplinkAdapterRef = useRef<PhantomDeeplinkWalletAdapter | null>(null);

  const wallets = useMemo<Adapter[]>(() => {
    if (!hasDeeplinkSession) return mwaWallets;
    if (!deeplinkAdapterRef.current) {
      deeplinkAdapterRef.current = new PhantomDeeplinkWalletAdapter(settings.cluster);
    } else {
      deeplinkAdapterRef.current.setCluster(settings.cluster);
      deeplinkAdapterRef.current.syncReadyState();
    }
    return [...mwaWallets, deeplinkAdapterRef.current];
  }, [hasDeeplinkSession, mwaWallets, settings.cluster]);

  const suppressAutoConnectErrorsRef = useRef(false);

  const handleAutoConnect = useCallback(
    (adapter: Adapter) =>
      autoConnectMobileWallet(adapter, {
        onSuppressErrorsChange: (suppress) => {
          suppressAutoConnectErrorsRef.current = suppress;
        },
      }),
    []
  );

  const pushToast = toastActions?.push;
  const onWalletError = useCallback(
    (err: { name?: string; message?: string }) => {
      if (suppressAutoConnectErrorsRef.current) {
        return;
      }
      const tag = `${err.name ?? ""} ${err.message ?? ""}`;
      if (/WalletNotSelected|WalletNotReady|WalletLoad|WalletSignTransaction|WalletSendTransaction/i.test(tag)) {
        return;
      }
      logTxErrorOnce("wallet.adapter", err);
      const detail = formatWalletErrorDetail(err, t);
      pushToast?.("err", t("errors.wallet"), detail);
      queueMicrotask(() => {
        reportClientDiagOnce(err, {
          event: "connect_err",
          action: "wallet.adapter",
          classifiedAs: parseTxError(err),
          detail: formatRawSigningError(err),
        });
      });
    },
    [pushToast, t]
  );

  return (
    <SettingsContext.Provider value={settingsValue}>
      <ConnectionProvider endpoint={settings.rpcUrl} config={CONNECTION_CONFIG}>
        <WalletProvider wallets={wallets} autoConnect={handleAutoConnect} onError={onWalletError}>
          <GuestSessionProvider>
            <PhantomDeeplinkController />
            <NavHistoryTracker />
            {children}
          </GuestSessionProvider>
        </WalletProvider>
      </ConnectionProvider>
    </SettingsContext.Provider>
  );
}

function ToastLinkFallback() {
  const t = useT();
  return <>{t("tx.view")}</>;
}

function ToastViewport({
  toasts,
  dismiss,
}: {
  toasts: ToastItem[];
  dismiss: (id: number) => void;
}) {
  const isMobile = useIsMobile();
  const pathname = usePathname();
  const t = useT();
  const isDetail = isMobile && isMarketDetailPathname(pathname);
  return (
    <div
      data-testid={isMobile ? "mobile-toast-viewport" : "desktop-toast-viewport"}
      className={
        isMobile
          ? `m-toast-viewport${isDetail ? " m-toast-detail" : ""} pointer-events-none fixed z-[80] flex flex-col gap-2`
          : "pointer-events-none fixed bottom-5 right-5 z-[80] flex w-[min(92vw,360px)] flex-col gap-2"
      }
    >
      {toasts.map((item) => (
        <div
          key={item.id}
          role={item.kind === "err" ? "alert" : "status"}
          aria-live={item.kind === "err" ? "assertive" : "polite"}
          data-testid={
            item.recovery?.kind === "phantom-mwa-reauth"
              ? "phantom-mwa-reauth-guidance"
              : undefined
          }
          className={`toast-in pointer-events-auto border px-4 py-3 text-left shadow-glow backdrop-blur-2xl ${
            item.kind === "ok"
              ? "border-[var(--yes-line)] bg-[var(--float-bg)] text-[var(--yes)]"
              : item.kind === "err"
                ? "border-[var(--no)]/60 bg-[var(--float-bg)] text-[var(--no)]"
                : "border-[var(--card-line)] bg-[var(--float-bg)] text-[var(--ink)]"
          }`}
        >
          {item.recovery?.kind === "phantom-mwa-reauth" ? (
            <div className="flex flex-col gap-2.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-medium" data-testid="mwa-reauth-guidance-title">
                    {t("mwa.reauthRejectedTitle")}
                  </div>
                  {item.title && item.title !== t("mwa.reauthRejectedTitle") ? (
                    <div className="mt-0.5 text-xs text-[var(--ink-2)]">{item.title}</div>
                  ) : null}
                </div>
                <button
                  type="button"
                  aria-label={t("common.close")}
                  onClick={() => dismiss(item.id)}
                  className="-mr-1 -mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center text-[var(--ink-2)] transition-colors hover:text-[var(--ink-strong)]"
                >
                  <X className="h-3.5 w-3.5" aria-hidden />
                </button>
              </div>
              <p
                data-testid="mwa-reauth-guidance-options"
                className="text-xs leading-relaxed text-[var(--ink-2)]"
              >
                {t("mwa.reauthRejectedOptions")}
              </p>
              <a
                href={item.recovery.browseUrl}
                rel="noopener noreferrer"
                data-testid="phantom-open-in-app-link"
                className="btn-primary inline-flex h-9 w-full items-center justify-center gap-1.5 px-3 text-xs font-semibold"
              >
                <span>{t("mwa.phantomOpenInApp")}</span>
                <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden />
              </a>
              <button
                type="button"
                data-testid="phantom-deeplink-connect-btn"
                onClick={() => {
                  const targetCluster =
                    item.recovery?.cluster ?? (DEFAULT_CLUSTER as ClusterName);
                  dismiss(item.id);
                  startPhantomDeeplinkConnect({ cluster: targetCluster });
                }}
                className="btn-ghost inline-flex h-9 w-full items-center justify-center gap-1.5 px-3 text-xs font-medium"
              >
                <span>{t("mwa.phantomDeeplinkConnect")}</span>
              </button>
              <p
                data-testid="phantom-solflare-hint"
                className="text-xs leading-relaxed text-[var(--ink-2)]"
              >
                {t("mwa.phantomTrySolflare")}
              </p>
              {item.detail ? (
                <div
                  data-testid="phantom-reauth-raw-error"
                  className="break-words border-t border-[var(--no)]/25 pt-2 text-[11px] leading-relaxed text-[var(--no)]/85"
                >
                  {item.detail}
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <button type="button" className="w-full text-left" onClick={() => dismiss(item.id)}>
                <div className="font-medium">{item.title}</div>
                {item.detail && !item.href ? (
                  <div
                    className={
                      item.kind === "err"
                        ? "mt-1 break-words text-xs text-[var(--no)]/90"
                        : "mt-1 break-words text-xs text-mute"
                    }
                  >
                    {item.detail}
                  </div>
                ) : null}
              </button>
              {item.href ? (
                <a
                  href={item.href}
                  target="_blank"
                  rel="noreferrer"
                  className="link-accent mt-2 inline-block text-xs"
                >
                  {item.detail ?? <ToastLinkFallback />}
                </a>
              ) : null}
            </>
          )}
        </div>
      ))}
    </div>
  );
}

export function Providers({
  children,
  initialIsMobile = false,
}: {
  children: ReactNode;
  initialIsMobile?: boolean;
}) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 15_000,
            gcTime: 5 * 60_000,
            refetchOnWindowFocus: false,
            retry: 1,
          },
        },
      })
  );
  return (
    <QueryClientProvider client={queryClient}>
      <ViewportProvider initialIsMobile={initialIsMobile}>
        <LocaleProvider>
          <ToastProvider>
            <RefreshProvider>
              <SettingsInner>{children}</SettingsInner>
            </RefreshProvider>
          </ToastProvider>
        </LocaleProvider>
      </ViewportProvider>
    </QueryClientProvider>
  );
}


