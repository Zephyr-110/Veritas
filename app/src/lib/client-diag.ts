export type ClientDiagEvent = "connect_ok" | "connect_err" | "sign_ok" | "sign_err";

export const CLIENT_DIAG_ENDPOINT = "/api/client-diag";

export const CLIENT_DIAG_EVENTS: readonly ClientDiagEvent[] = [
  "connect_ok",
  "connect_err",
  "sign_ok",
  "sign_err",
] as const;

export type ClientDiagPayload = {
  event: ClientDiagEvent;
  detail: string;
  classifiedAs?: string;
  action?: string;
  path?: string;
  ua?: string;
};

const MAX_DETAIL_LEN = 1200;
const MAX_META_LEN = 128;
const MAX_UA_LEN = 400;

const reportedErrors = new WeakSet<object>();

/**
 * Defensively strips any accidental raw `auth_token` values while keeping safe
 * presence flags (`tok=0`, `tok=1`) intact.
 */
export function scrubDiagSecrets(input: string): string {
  return input
    .replace(/("auth_token"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2")
    .replace(/(auth_token\s*[=:]\s*)([^\s,;}\]'"]+)/gi, "$1[REDACTED]")
    .replace(/("(?:session|secretKey)"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2")
    .replace(/((?:^|[\s,;])(?:session|secretKey)\s*[=:]\s*)([^\s,;}\]'"]+)/gi, "$1[REDACTED]");
}

export function sanitizeDiagField(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  const cleaned = scrubDiagSecrets(raw).replace(/[\r\n\t]+/g, " ").trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

/**
 * Fire-and-forget client diagnostic POST to same-origin `/api/client-diag`.
 * Never throws, never blocks wallet UX, and never sends raw `auth_token` values.
 */
export function reportClientDiag(payload: ClientDiagPayload): void {
  if (typeof window === "undefined" || typeof window.fetch !== "function") return;
  try {
    const body = JSON.stringify({
      event: payload.event,
      detail: sanitizeDiagField(payload.detail, MAX_DETAIL_LEN),
      ...(payload.classifiedAs
        ? { classifiedAs: sanitizeDiagField(payload.classifiedAs, MAX_META_LEN) }
        : {}),
      ...(payload.action ? { action: sanitizeDiagField(payload.action, MAX_META_LEN) } : {}),
      path: sanitizeDiagField(payload.path ?? window.location?.pathname ?? "", MAX_META_LEN),
      ua: sanitizeDiagField(payload.ua ?? window.navigator?.userAgent ?? "", MAX_UA_LEN),
    });
    const req = window.fetch(CLIENT_DIAG_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      keepalive: true,
    });
    if (req && typeof req.catch === "function") {
      void req.catch(() => {});
    }
  } catch {
    /* never block or throw from fire-and-forget diagnostics */
  }
}

/**
 * Deduplicated fire-and-forget diagnostic reporter keyed on the error object,
 * preventing duplicate POSTs when the same error propagates across adapter and UI layers.
 */
export function reportClientDiagOnce(err: unknown, payload: ClientDiagPayload): void {
  if (err && typeof err === "object") {
    if (reportedErrors.has(err)) return;
    reportedErrors.add(err);
  }
  reportClientDiag(payload);
}
