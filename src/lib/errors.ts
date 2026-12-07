/**
 * SHIM for the two error helpers of the host app the library calls: `describeFailure` (one log-safe line that names a
 * failure) and `sanitizeErrorText` (credentials out of text before it reaches a log or a database). The app's sanitizer
 * also knows the key shapes of its own providers; this one covers the general shapes: credentials in a URL's user part
 * or query, `Authorization` and `Bearer` values, `key=value` pairs whose name says secret, and PEM private keys.
 */

const SENSITIVE_QUERY_KEYS = /(?:^|[-_])(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth(?:orization)?|password|secret|signature|sig|token|credential|code|key)(?:$|[-_])/i;
const URL_IN_TEXT = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

export function sanitizeErrorText(value: unknown, redactValues: readonly string[] = []): string {
  let text = String(value ?? "");
  for (const secret of redactValues) {
    if (secret.length < 8) continue;
    for (const candidate of new Set([secret, encodeURIComponent(secret)])) text = text.split(candidate).join("[REDACTED]");
  }
  return text
    .replace(URL_IN_TEXT, (raw) => {
      try {
        const url = new URL(raw);
        if (url.username || url.password) {
          url.username = "[REDACTED]";
          url.password = "[REDACTED]";
        }
        for (const [name] of url.searchParams) if (SENSITIVE_QUERY_KEYS.test(name)) url.searchParams.set(name, "[REDACTED]");
        return url.toString().replaceAll("%5BREDACTED%5D", "[REDACTED]");
      } catch {
        return raw;
      }
    })
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/gi, "[REDACTED]")
    .replace(/(\bauthorization\b\s*[:=]\s*)(?:(?:Basic|Bearer)\s+)?[^\s"',;]+/gi, "$1[REDACTED]")
    .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [REDACTED]")
    .replace(
      /(["']?\b(?:[a-z0-9]+[_-])*(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|secret|signature|token|credential)\b["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
      "$1[REDACTED]",
    )
    .replace(/[\r\n\t]+/g, " ");
}

/** `name code: message ← cause`, to `depth` causes. */
function named(error: Error, depth: number): string {
  const { code, cause } = error as { code?: unknown; cause?: unknown };
  const head = `${error.name}${typeof code === "string" || typeof code === "number" ? ` ${code}` : ""}: ${error.message || "(no message)"}`;
  if (cause === undefined || cause === null || depth <= 1) return head;
  return `${head} ← ${cause instanceof Error ? named(cause, depth - 1) : String(cause)}`;
}

/** One log-safe line that names a failure: the sanitized `name: message`, then the first stack frame, capped at `max`. */
export function describeFailure(error: unknown, max = 300): string {
  const text = sanitizeErrorText(error instanceof Error ? named(error, 3) : error);
  const frame =
    error instanceof Error
      ? ((error.stack ?? "")
          .split("\n")
          .map((line) => line.trim())
          .find((line) => line.startsWith("at ")) ?? "")
      : "";
  const line = frame === "" ? text : `${text} — ${frame}`;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
