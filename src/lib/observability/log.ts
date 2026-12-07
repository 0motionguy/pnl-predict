/**
 * SHIM for the host app's structured logger: one JSON line to stdout (warn and error to stderr), the same call shape
 * as the app's `log(level, subsystem, fields)`.
 *
 * It does not sanitize the fields it is handed: a caller that logs an error message cleans it first
 * (`describeFailure` in ../errors), as every call in src/lib/predict does.
 */

export type LogLevel = "info" | "warn" | "error";

export function log(level: LogLevel, subsystem: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ time: new Date().toISOString(), level, subsystem, ...fields }, (_key, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value,
  );
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}
