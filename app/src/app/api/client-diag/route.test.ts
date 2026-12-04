import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { resolveClientDiagLogPath } from "@/lib/client-diag-server";
import { resetServerSecurityForTests } from "@/lib/server-security";
import { POST } from "./route";

function makeReq(
  body: unknown,
  headers: Record<string, string> = {}
) {
  return new Request("https://veritas.zephyr110.com/api/client-diag", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://veritas.zephyr110.com",
      "sec-fetch-site": "same-origin",
      "user-agent":
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile Safari/537.36",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /api/client-diag", () => {
  const origDiagPath = process.env.VERITAS_CLIENT_DIAG_PATH;
  let tempDir: string | null = null;

  beforeEach(() => {
    resetServerSecurityForTests();
    delete process.env.VERITAS_CLIENT_DIAG_PATH;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origDiagPath === undefined) delete process.env.VERITAS_CLIENT_DIAG_PATH;
    else process.env.VERITAS_CLIENT_DIAG_PATH = origDiagPath;
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("defaults the log path to ~/veritas-data/client-diag.jsonl outside app/", () => {
    const resolved = resolveClientDiagLogPath();
    expect(resolved).toBe(path.join(os.homedir(), "veritas-data", "client-diag.jsonl"));
    expect(resolved.startsWith(process.cwd())).toBe(false);
  });

  it("appends one JSON line per event, logs to console.info, and scrubs raw auth_token while preserving tok=1", async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "veritas-client-diag-"));
    const logPath = path.join(tempDir, "nested", "client-diag.jsonl");
    process.env.VERITAS_CLIENT_DIAG_PATH = logPath;
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    const res1 = await POST(
      makeReq({
        event: "connect_err",
        action: "mwa.connect",
        classifiedAs: "errors.walletAuthRejected",
        path: "/markets",
        detail:
          'WalletConnectionError: authorization request failed <- SolanaMobileWalletAdapterProtocolError(code=-1): authorization request failed | chain=solana:devnet,tok=1,icon=https://veritas.zephyr110.com/icon-512.png auth_token=SECRET_SHOULD_NOT_APPEAR',
      })
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true, written: true });

    const res2 = await POST(
      makeReq({
        event: "sign_ok",
        action: "mwa.signTransaction",
        path: "/markets/abc",
        detail: "chain=solana:devnet,tok=1,signTx=1,sendTx=1,icon=https://veritas.zephyr110.com/icon-512.png",
      })
    );
    expect(res2.status).toBe(200);

    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);

    const rec1 = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(rec1.event).toBe("connect_err");
    expect(rec1.action).toBe("mwa.connect");
    expect(rec1.classifiedAs).toBe("errors.walletAuthRejected");
    expect(rec1.path).toBe("/markets");
    expect(typeof rec1.ts).toBe("string");
    expect(String(rec1.ua)).toContain("Android 14");
    expect(String(rec1.detail)).toContain("SolanaMobileWalletAdapterProtocolError(code=-1)");
    expect(String(rec1.detail)).toContain("tok=1");
    expect(String(rec1.detail)).not.toContain("SECRET_SHOULD_NOT_APPEAR");
    expect(String(rec1.detail)).toContain("auth_token=[REDACTED]");

    const rec2 = JSON.parse(lines[1]) as Record<string, unknown>;
    expect(rec2.event).toBe("sign_ok");
    expect(String(rec2.detail)).toContain("icon-512.png");
    expect(infoSpy).toHaveBeenCalledTimes(2);
  });

  it("rejects cross-origin, non-JSON, invalid event, and oversized payloads", async () => {
    tempDir = mkdtempSync(path.join(os.tmpdir(), "veritas-client-diag-err-"));
    process.env.VERITAS_CLIENT_DIAG_PATH = path.join(tempDir, "client-diag.jsonl");

    const crossOrigin = await POST(
      makeReq(
        { event: "connect_err", detail: "x" },
        { origin: "https://evil.example", "sec-fetch-site": "cross-site" }
      )
    );
    expect(crossOrigin.status).toBe(403);

    const badMime = await POST(
      makeReq({ event: "connect_err", detail: "x" }, { "content-type": "text/plain" })
    );
    expect(badMime.status).toBe(415);

    const badEvent = await POST(makeReq({ event: "arbitrary_event", detail: "x" }));
    expect(badEvent.status).toBe(400);

    const oversized = await POST(
      makeReq({ event: "sign_err", detail: "A".repeat(5000) })
    );
    expect(oversized.status).toBe(413);
  });
});
