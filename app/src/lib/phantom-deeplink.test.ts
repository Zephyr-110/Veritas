// @vitest-environment node
import bs58 from "bs58";
import nacl from "tweetnacl";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { SolanaMobileWalletAdapterWalletName } from "@solana-mobile/wallet-adapter-mobile";
import {
  Keypair,
  SystemProgram,
  Transaction,
  type Connection,
} from "@solana/web3.js";
import { ConfirmedTransactionError, isBlockhashExpiredError, parseTxError } from "./errors";
import {
  MWA_AUTH_CACHE_KEY,
  WALLET_NAME_STORAGE_KEY,
  autoConnectMobileWallet,
  markUserWalletSelect,
} from "./mwa";
import {
  PHANTOM_DEEPLINK_APP_URL,
  PHANTOM_DEEPLINK_KEYPAIR_KEY,
  PHANTOM_DEEPLINK_PENDING_KEY,
  PHANTOM_DEEPLINK_SESSION_KEY,
  PHANTOM_DEEPLINK_WALLET_NAME,
  PHANTOM_UL_V1_BASE,
  PhantomDeeplinkError,
  PhantomDeeplinkWalletAdapter,
  broadcastPhantomDeeplinkTransaction,
  buildPhantomCallbackError,
  buildPhantomConnectUrl,
  buildPhantomDisconnectUrl,
  buildPhantomSignTransactionUrl,
  clearPhantomDeeplinkStorage,
  confirmPhantomDeeplinkSignature,
  consumePendingPhantomAction,
  derivePhantomSharedSecret,
  encryptPhantomPayload,
  extractPhantomCallbackParams,
  generatePhantomDappKeypair,
  hasStoredPhantomDeeplinkSession,
  parsePhantomConnectCallback,
  parsePhantomSignTransactionCallback,
  phantomClusterForCluster,
  readPendingPhantomAction,
  readPhantomDeeplinkKeypair,
  readPhantomDeeplinkSession,
  savePhantomDeeplinkKeypair,
  savePhantomDeeplinkSession,
  sendIxsViaPhantomDeeplink,
  setPhantomDeeplinkNavigator,
  startPhantomDeeplinkConnect,
  stripPhantomCallbackParams,
} from "./phantom-deeplink";

const ANDROID_CHROME_UA =
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

function encryptAsPhantom(
  payload: Record<string, unknown>,
  phantomSecretKey: Uint8Array,
  dappPublicKeyBase58: string
): { nonce: string; data: string } {
  const shared = nacl.box.before(Uint8Array.from(bs58.decode(dappPublicKeyBase58)), phantomSecretKey);
  const nonceBytes = nacl.randomBytes(nacl.box.nonceLength);
  const cipher = nacl.box.after(
    Uint8Array.from(new TextEncoder().encode(JSON.stringify(payload))),
    nonceBytes,
    shared
  );
  return {
    nonce: bs58.encode(nonceBytes),
    data: bs58.encode(cipher),
  };
}

function decryptAsPhantom<T>(
  payloadBase58: string,
  nonceBase58: string,
  phantomSecretKey: Uint8Array,
  dappPublicKeyBase58: string
): T {
  const shared = nacl.box.before(Uint8Array.from(bs58.decode(dappPublicKeyBase58)), phantomSecretKey);
  const opened = nacl.box.open.after(
    Uint8Array.from(bs58.decode(payloadBase58)),
    Uint8Array.from(bs58.decode(nonceBase58)),
    shared
  );
  if (!opened) throw new Error("phantom decrypt failed");
  return JSON.parse(new TextDecoder().decode(opened)) as T;
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

const TEST_PAGE_URL =
  "https://veritas.zephyr110.com/markets/4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T?side=yes";

describe("Phantom Universal Links v1 protocol & adapter", () => {
  beforeEach(() => {
    const storage = createMemoryStorage();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        localStorage: storage,
        location: {
          href: TEST_PAGE_URL,
          pathname: "/markets/4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T",
          assign: vi.fn(),
        },
        navigator: {
          userAgent: ANDROID_CHROME_UA,
        },
        fetch: vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
      },
    });
  });

  afterEach(() => {
    clearPhantomDeeplinkStorage();
    setPhantomDeeplinkNavigator(null);
    window.localStorage.removeItem(MWA_AUTH_CACHE_KEY);
    window.localStorage.removeItem(WALLET_NAME_STORAGE_KEY);
    vi.restoreAllMocks();
  });

  it("maps clusters accurately and always requires explicit cluster in connect URL", () => {
    expect(phantomClusterForCluster("devnet")).toBe("devnet");
    expect(phantomClusterForCluster("localnet")).toBe("devnet");
    expect(phantomClusterForCluster("testnet")).toBe("testnet");
    expect(phantomClusterForCluster("mainnet-beta")).toBe("mainnet-beta");

    const kp = generatePhantomDappKeypair();
    const redirectLink = "https://veritas.zephyr110.com/markets/abc?side=yes";
    const url = buildPhantomConnectUrl({
      dappEncryptionPublicKey: kp.publicKey,
      redirectLink,
      cluster: "devnet",
    });

    expect(url.startsWith(`${PHANTOM_UL_V1_BASE}connect?`)).toBe(true);
    const parsed = new URL(url);
    expect(parsed.searchParams.get("app_url")).toBe(PHANTOM_DEEPLINK_APP_URL);
    expect(parsed.searchParams.get("dapp_encryption_public_key")).toBe(kp.publicKey);
    expect(parsed.searchParams.get("redirect_link")).toBe(redirectLink);
    expect(parsed.searchParams.get("cluster")).toBe("devnet");
  });

  it("performs NaCl box (X25519) key exchange, encrypts/decrypts connect, signTransaction, and disconnect payloads", () => {
    const dappKp = generatePhantomDappKeypair();
    const phantomKp = nacl.box.keyPair();
    const phantomPubBase58 = bs58.encode(phantomKp.publicKey);
    const walletKp = Keypair.generate();
    const sessionToken = "phantom-session-token-v1-abc";

    // 1. Connect response from Phantom -> dApp decrypts { public_key, session }
    const connectResp = encryptAsPhantom(
      { public_key: walletKp.publicKey.toBase58(), session: sessionToken },
      phantomKp.secretKey,
      dappKp.publicKey
    );
    const parsedConnect = parsePhantomConnectCallback(
      {
        phantomEncryptionPublicKey: phantomPubBase58,
        nonce: connectResp.nonce,
        data: connectResp.data,
      },
      dappKp.secretKey
    );
    expect(parsedConnect).toEqual({
      publicKey: walletKp.publicKey.toBase58(),
      session: sessionToken,
    });

    // Tampered ciphertext or wrong secret key must throw PhantomDeeplinkError
    const wrongDappKp = generatePhantomDappKeypair();
    expect(() =>
      parsePhantomConnectCallback(
        {
          phantomEncryptionPublicKey: phantomPubBase58,
          nonce: connectResp.nonce,
          data: connectResp.data,
        },
        wrongDappKp.secretKey
      )
    ).toThrow(PhantomDeeplinkError);

    // 2. signTransaction request -> Phantom decrypts { session, transaction } and recovers exact tx
    const sharedSecret = derivePhantomSharedSecret(phantomPubBase58, dappKp.secretKey);
    const dest = Keypair.generate().publicKey;
    const recentBlockhash = Keypair.generate().publicKey.toBase58();
    const tx = new Transaction({
      feePayer: walletKp.publicKey,
      recentBlockhash,
    }).add(
      SystemProgram.transfer({
        fromPubkey: walletKp.publicKey,
        toPubkey: dest,
        lamports: 1000,
      })
    );

    const signUrl = buildPhantomSignTransactionUrl({
      dappEncryptionPublicKey: dappKp.publicKey,
      redirectLink: "https://veritas.zephyr110.com/markets/abc",
      session: sessionToken,
      transaction: tx,
      sharedSecret,
    });
    expect(signUrl.startsWith(`${PHANTOM_UL_V1_BASE}signTransaction?`)).toBe(true);
    const signParsed = new URL(signUrl);
    expect(signParsed.searchParams.get("dapp_encryption_public_key")).toBe(dappKp.publicKey);
    expect(signParsed.searchParams.get("redirect_link")).toBe(
      "https://veritas.zephyr110.com/markets/abc"
    );

    const decryptedSignPayload = decryptAsPhantom<{ session: string; transaction: string }>(
      signParsed.searchParams.get("payload")!,
      signParsed.searchParams.get("nonce")!,
      phantomKp.secretKey,
      dappKp.publicKey
    );
    expect(decryptedSignPayload.session).toBe(sessionToken);
    const recoveredTx = Transaction.from(bs58.decode(decryptedSignPayload.transaction));
    expect(recoveredTx.feePayer?.toBase58()).toBe(walletKp.publicKey.toBase58());
    expect(recoveredTx.recentBlockhash).toBe(recentBlockhash);
    expect(recoveredTx.instructions).toHaveLength(1);

    // 3. signTransaction response from Phantom -> dApp decrypts { transaction } (signed base58) and decodes raw bytes
    recoveredTx.sign(walletKp);
    const signedRaw = recoveredTx.serialize();
    const signedBase58 = bs58.encode(signedRaw);
    const signResp = encryptAsPhantom(
      { transaction: signedBase58 },
      phantomKp.secretKey,
      dappKp.publicKey
    );
    const parsedSign = parsePhantomSignTransactionCallback(
      { nonce: signResp.nonce, data: signResp.data },
      phantomPubBase58,
      dappKp.secretKey
    );
    expect(parsedSign.transaction).toBe(signedBase58);
    expect(Array.from(parsedSign.rawTransaction)).toEqual(Array.from(signedRaw));
    const roundTrippedSigned = Transaction.from(parsedSign.rawTransaction);
    expect(roundTrippedSigned.verifySignatures()).toBe(true);

    // Missing or malformed transaction field must throw PhantomDeeplinkError
    const badResp = encryptAsPhantom({ signature: "not-a-tx" }, phantomKp.secretKey, dappKp.publicKey);
    expect(() =>
      parsePhantomSignTransactionCallback(
        { nonce: badResp.nonce, data: badResp.data },
        phantomPubBase58,
        dappKp.secretKey
      )
    ).toThrow(PhantomDeeplinkError);

    // 4. disconnect request -> Phantom decrypts { session }
    const disconnectUrl = buildPhantomDisconnectUrl({
      dappEncryptionPublicKey: dappKp.publicKey,
      redirectLink: "https://veritas.zephyr110.com/markets/abc",
      session: sessionToken,
      sharedSecret,
    });
    expect(disconnectUrl.startsWith(`${PHANTOM_UL_V1_BASE}disconnect?`)).toBe(true);
    const disconnectParsed = new URL(disconnectUrl);
    const decryptedDisconnect = decryptAsPhantom<{ session: string }>(
      disconnectParsed.searchParams.get("payload")!,
      disconnectParsed.searchParams.get("nonce")!,
      phantomKp.secretKey,
      dappKp.publicKey
    );
    expect(decryptedDisconnect).toEqual({ session: sessionToken });
  });

  it("extracts and strips Phantom callback params without clobbering site query params or hashes", () => {
    const clean = "https://veritas.zephyr110.com/markets/abc?side=yes&tab=sell#settle-claim";
    expect(extractPhantomCallbackParams(clean)).toBeNull();
    expect(stripPhantomCallbackParams(clean)).toBe(clean);

    const connectHref =
      "https://veritas.zephyr110.com/markets/abc?side=yes&phantom_encryption_public_key=PK1&nonce=N1&data=D1#settle-claim";
    expect(extractPhantomCallbackParams(connectHref)).toEqual({
      kind: "connect",
      phantomEncryptionPublicKey: "PK1",
      nonce: "N1",
      data: "D1",
    });
    expect(stripPhantomCallbackParams(connectHref)).toBe(
      "https://veritas.zephyr110.com/markets/abc?side=yes#settle-claim"
    );

    const signHref = "https://veritas.zephyr110.com/markets/abc?nonce=N2&data=D2";
    expect(extractPhantomCallbackParams(signHref)).toEqual({
      kind: "encrypted",
      nonce: "N2",
      data: "D2",
    });
    expect(stripPhantomCallbackParams(signHref)).toBe("https://veritas.zephyr110.com/markets/abc");

    const errHref =
      "https://veritas.zephyr110.com/markets/abc?errorCode=4001&errorMessage=User+rejected+the+request.";
    expect(extractPhantomCallbackParams(errHref)).toEqual({
      kind: "error",
      errorCode: "4001",
      errorMessage: "User rejected the request.",
    });
    expect(stripPhantomCallbackParams(errHref)).toBe("https://veritas.zephyr110.com/markets/abc");

    const rejErr = buildPhantomCallbackError("4001", "User rejected the request.", false);
    expect(parseTxError(rejErr)).toBe("errors.rejected");
    const authRejErr = buildPhantomCallbackError("4001", "Declined", true);
    expect(parseTxError(authRejErr)).toBe("errors.walletAuthRejected");
  });

  it("startPhantomDeeplinkConnect persists keypair + pending action, clears stale MWA selection, and redirects", () => {
    window.localStorage.setItem(MWA_AUTH_CACHE_KEY, JSON.stringify({ auth_token: "stale" }));
    window.localStorage.setItem(
      WALLET_NAME_STORAGE_KEY,
      JSON.stringify(SolanaMobileWalletAdapterWalletName)
    );

    const navigated: string[] = [];
    const url = startPhantomDeeplinkConnect({
      cluster: "devnet",
      navigate: (u) => navigated.push(u),
    });

    expect(navigated).toEqual([url]);
    const kp = readPhantomDeeplinkKeypair();
    expect(kp).not.toBeNull();
    const pending = readPendingPhantomAction();
    expect(pending?.kind).toBe("connect");
    expect(pending?.cluster).toBe("devnet");
    expect(window.localStorage.getItem(MWA_AUTH_CACHE_KEY)).toBeNull();
    expect(window.localStorage.getItem(WALLET_NAME_STORAGE_KEY)).toBeNull();

    const parsed = new URL(url);
    expect(parsed.searchParams.get("dapp_encryption_public_key")).toBe(kp!.publicKey);
    expect(parsed.searchParams.get("cluster")).toBe("devnet");
    expect(parsed.searchParams.get("app_url")).toBe("https://veritas.zephyr110.com");
    expect(parsed.searchParams.get("redirect_link")).toBe(
      "https://veritas.zephyr110.com/markets/4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T?side=yes"
    );

    // consumePendingPhantomAction is atomic (returns once then null)
    expect(consumePendingPhantomAction()?.kind).toBe("connect");
    expect(readPendingPhantomAction()).toBeNull();
  });

  it("sendIxsViaPhantomDeeplink fetches fresh blockhash, persists pending tx metadata, and navigates with encrypted tx", async () => {
    const dappKp = generatePhantomDappKeypair();
    savePhantomDeeplinkKeypair(dappKp);
    const phantomKp = nacl.box.keyPair();
    const phantomPubBase58 = bs58.encode(phantomKp.publicKey);
    const walletKp = Keypair.generate();
    savePhantomDeeplinkSession({
      version: 1,
      publicKey: walletKp.publicKey.toBase58(),
      session: "sess-123",
      phantomEncryptionPublicKey: phantomPubBase58,
      cluster: "devnet",
      connectedAt: Date.now(),
    });

    const freshBlockhash = Keypair.generate().publicKey.toBase58();
    const connection = {
      getLatestBlockhash: vi.fn().mockResolvedValue({
        blockhash: freshBlockhash,
        lastValidBlockHeight: 99_999,
      }),
    } as unknown as Connection;

    const ix = SystemProgram.transfer({
      fromPubkey: walletKp.publicKey,
      toPubkey: Keypair.generate().publicKey,
      lamports: 5000,
    });

    const navigated: string[] = [];
    const res = await sendIxsViaPhantomDeeplink(connection, walletKp.publicKey, [ix], {
      label: "买入 YES",
      action: "bet",
      marketAddress: "MKT_1",
      cluster: "devnet",
      navigate: (u) => navigated.push(u),
    });

    expect(connection.getLatestBlockhash).toHaveBeenCalledWith("confirmed");
    expect(res.blockhash).toBe(freshBlockhash);
    expect(res.lastValidBlockHeight).toBe(99_999);
    expect(res.url.startsWith(`${PHANTOM_UL_V1_BASE}signTransaction?`)).toBe(true);
    expect(navigated).toEqual([res.url]);

    const pending = readPendingPhantomAction();
    expect(pending).toMatchObject({
      kind: "signTransaction",
      label: "买入 YES",
      action: "bet",
      marketAddress: "MKT_1",
      blockhash: freshBlockhash,
      lastValidBlockHeight: 99_999,
      walletPublicKey: walletKp.publicKey.toBase58(),
    });

    const parsed = new URL(res.url);
    const decrypted = decryptAsPhantom<{ session: string; transaction: string }>(
      parsed.searchParams.get("payload")!,
      parsed.searchParams.get("nonce")!,
      phantomKp.secretKey,
      dappKp.publicKey
    );
    expect(decrypted.session).toBe("sess-123");
    const tx = Transaction.from(bs58.decode(decrypted.transaction));
    expect(tx.recentBlockhash).toBe(freshBlockhash);
    expect(tx.feePayer?.toBase58()).toBe(walletKp.publicKey.toBase58());
  });

  it("broadcastPhantomDeeplinkTransaction sends signed raw bytes via RPC with preflight and surfaces RPC/blockhash errors cleanly", async () => {
    const rawBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const broadcastSig = bs58.encode(nacl.randomBytes(64));
    const okConn = {
      sendRawTransaction: vi.fn().mockResolvedValue(broadcastSig),
    } as unknown as Connection;

    const sig = await broadcastPhantomDeeplinkTransaction(okConn, rawBytes);
    expect(sig).toBe(broadcastSig);
    expect(okConn.sendRawTransaction).toHaveBeenCalledWith(rawBytes, {
      skipPreflight: false,
      preflightCommitment: "confirmed",
    });

    const expiredConn = {
      sendRawTransaction: vi.fn().mockRejectedValue(new Error("Blockhash not found")),
    } as unknown as Connection;
    const err = await broadcastPhantomDeeplinkTransaction(expiredConn, rawBytes).catch((e) => e);
    expect(isBlockhashExpiredError(err)).toBe(true);
  });

  it("confirmPhantomDeeplinkSignature handles confirmed, on-chain err, and expired blockhash accurately", async () => {
    // 1. Confirmed on second poll
    let statusCalls = 0;
    const confirmedConn = {
      getSignatureStatuses: vi.fn(async () => {
        statusCalls += 1;
        return {
          value: [statusCalls >= 2 ? { err: null, confirmationStatus: "confirmed" } : null],
        };
      }),
      getBlockHeight: vi.fn(async () => 100),
    } as unknown as Connection;

    await expect(
      confirmPhantomDeeplinkSignature(
        confirmedConn,
        { signature: "sig-ok", lastValidBlockHeight: 120 },
        { pollIntervalMs: 50, maxWaitMs: 2000 }
      )
    ).resolves.toBeUndefined();
    expect(statusCalls).toBe(2);

    // 2. On-chain execution error -> ConfirmedTransactionError
    const failedConn = {
      getSignatureStatuses: vi.fn(async () => ({
        value: [{ err: { InstructionError: [0, { Custom: 6008 }] }, confirmationStatus: "confirmed" }],
      })),
      getBlockHeight: vi.fn(async () => 100),
    } as unknown as Connection;

    await expect(
      confirmPhantomDeeplinkSignature(
        failedConn,
        { signature: "sig-fail", lastValidBlockHeight: 120 },
        { pollIntervalMs: 50, maxWaitMs: 2000 }
      )
    ).rejects.toBeInstanceOf(ConfirmedTransactionError);

    // 3. Block height exceeded with unlanded tx -> errors.blockhash
    const expiredConn = {
      getSignatureStatuses: vi.fn(async () => ({ value: [null] })),
      getBlockHeight: vi.fn(async () => 125),
    } as unknown as Connection;

    const expiredErr = await confirmPhantomDeeplinkSignature(
      expiredConn,
      { signature: "sig-expired", lastValidBlockHeight: 120 },
      { pollIntervalMs: 50, maxWaitMs: 2000 }
    ).catch((e) => e);
    expect(isBlockhashExpiredError(expiredErr)).toBe(true);
  });

  it("PhantomDeeplinkWalletAdapter restores locally without redirect, stays manual on plain refresh, and wipes storage on active disconnect", async () => {
    const fetchCalls: Array<{ url: unknown; body: string }> = [];
    const origFetch = window.fetch;
    Object.defineProperty(window, "fetch", {
      writable: true,
      configurable: true,
      value: vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        fetchCalls.push({ url, body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    });

    try {
      // No stored session -> Unsupported
      const adapterEmpty = new PhantomDeeplinkWalletAdapter("devnet");
      expect(adapterEmpty.readyState).toBe(WalletReadyState.Unsupported);
      expect(hasStoredPhantomDeeplinkSession()).toBe(false);

      // Save persisted session
      const dappKp = generatePhantomDappKeypair();
      savePhantomDeeplinkKeypair(dappKp);
      const phantomKp = nacl.box.keyPair();
      const walletKp = Keypair.generate();
      savePhantomDeeplinkSession({
        version: 1,
        publicKey: walletKp.publicKey.toBase58(),
        session: "sess-restore",
        phantomEncryptionPublicKey: bs58.encode(phantomKp.publicKey),
        cluster: "devnet",
        connectedAt: Date.now(),
      });

      const adapter = new PhantomDeeplinkWalletAdapter("devnet");
      expect(adapter.name).toBe(PHANTOM_DEEPLINK_WALLET_NAME);
      expect(adapter.readyState).toBe(WalletReadyState.Loadable);

      // Plain refresh autoConnect returns false (does not auto-connect silently)
      const shouldAuto = await autoConnectMobileWallet(adapter, { userAgent: ANDROID_CHROME_UA });
      expect(shouldAuto).toBe(false);
      expect(adapter.connected).toBe(false);

      // Disconnecting while NOT connected (e.g. wallet switch after refresh) preserves stored session
      await adapter.disconnect();
      expect(readPhantomDeeplinkSession()).not.toBeNull();

      // Explicit user selection triggers local restore without redirect
      const navigated: string[] = [];
      setPhantomDeeplinkNavigator((u) => navigated.push(u));
      markUserWalletSelect();
      expect(await autoConnectMobileWallet(adapter, { userAgent: ANDROID_CHROME_UA })).toBe(true);

      const onConnect = vi.fn();
      adapter.on("connect", onConnect);
      await adapter.connect();
      expect(navigated).toEqual([]);
      expect(adapter.connected).toBe(true);
      expect(adapter.publicKey?.toBase58()).toBe(walletKp.publicKey.toBase58());
      expect(onConnect).toHaveBeenCalledTimes(1);

      const diagConnect = fetchCalls.find((c) => c.url === "/api/client-diag");
      expect(diagConnect?.body).toContain("connect_ok");
      expect(diagConnect?.body).toContain("via=deeplink");
      expect(diagConnect?.body).not.toContain("sess-restore");

      // Active disconnect wipes session, keypair, and pending completely
      const onDisconnect = vi.fn();
      adapter.on("disconnect", onDisconnect);
      await adapter.disconnect();
      expect(adapter.connected).toBe(false);
      expect(adapter.publicKey).toBeNull();
      expect(adapter.readyState).toBe(WalletReadyState.Unsupported);
      expect(onDisconnect).toHaveBeenCalledTimes(1);
      expect(window.localStorage.getItem(PHANTOM_DEEPLINK_SESSION_KEY)).toBeNull();
      expect(window.localStorage.getItem(PHANTOM_DEEPLINK_KEYPAIR_KEY)).toBeNull();
      expect(window.localStorage.getItem(PHANTOM_DEEPLINK_PENDING_KEY)).toBeNull();
    } finally {
      Object.defineProperty(window, "fetch", {
        writable: true,
        configurable: true,
        value: origFetch,
      });
    }
  });

  it("encryptPhantomPayload never reuses nonces by default", () => {
    const a = nacl.box.keyPair();
    const b = nacl.box.keyPair();
    const secret = nacl.box.before(b.publicKey, a.secretKey);
    const e1 = encryptPhantomPayload({ session: "s1" }, secret);
    const e2 = encryptPhantomPayload({ session: "s1" }, secret);
    expect(e1.nonce).not.toBe(e2.nonce);
    expect(e1.payload).not.toBe(e2.payload);
  });
});
