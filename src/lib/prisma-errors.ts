/**
 * SHIM for the host app's Prisma error predicate the library calls (trade.ts). Read structurally, by Prisma's documented
 * error code, never by `instanceof` against a class re-exported from the generated client.
 */

/** The `code` off a Prisma error, or null when it carries none. */
export function prismaErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/** Prisma's unique-constraint violation. */
export function isUniqueViolation(error: unknown): boolean {
  return prismaErrorCode(error) === "P2002";
}
