import { sanitizeErrorText } from "@/lib/errors";

/**
 * SHIM for the host app's held read (the switch read in port/switches.ts uses it): one read in flight, the last answer
 * served at once, and never an answer past its max age. The app's module is kept here in its two functions the library
 * calls, `heldRead` and `forgetHeldRead`; its other helper (a counted-table extension) is not used by Predict and is
 * left out.
 *
 * Younger than `freshMs`: the held answer. Younger than `maxAgeMs`: the held answer at once, refreshed by the ONE read
 * in flight (started if none is). Older, or nothing held: the caller waits for that read. A failed read is logged and
 * never held, so the next caller past the fresh window reads again. Ages are monotonic (`performance.now()`).
 */
type Slot<T> = { last?: { at: number; value: T }; flight?: Promise<T> };
// On `globalThis`, not the module: two bundled copies of this module in one process must share one slot.
const holder = globalThis as unknown as { __pnlHeldReads?: Map<string, Slot<unknown>> };

/** `name` is the slot and the log label: `[<name>] refresh failed: …`. */
export function heldRead<T>(name: string, read: () => Promise<T>, freshMs: number, maxAgeMs: number): Promise<T> {
  const slots = (holder.__pnlHeldReads ??= new Map());
  const slot = (slots.get(name) ?? slots.set(name, {}).get(name)) as Slot<T>;
  const at = performance.now();
  const held = slot.last;
  const age = held && at >= held.at ? at - held.at : Infinity;
  if (held && age < freshMs) return Promise.resolve(held.value);
  const flight = slot.flight ?? refresh(name, slot, read, at);
  return held && age < maxAgeMs ? Promise.resolve(held.value) : flight;
}

/** The one read every caller shares. A caller answered from the held value never awaits it, so its failure is said here. */
function refresh<T>(name: string, slot: Slot<T>, read: () => Promise<T>, at: number): Promise<T> {
  const flight = read().then((value) => {
    slot.last = { at, value };
    return value;
  });
  slot.flight = flight;
  const land = () => {
    if (slot.flight === flight) slot.flight = undefined;
  };
  void flight.then(land, (error: unknown) => {
    land();
    console.error(`[${name}] refresh failed: ${sanitizeErrorText(error instanceof Error ? error.message : error)}`);
  });
  return flight;
}

/** Tests only: the next read of `name` goes to the store. */
export function forgetHeldRead(name: string): void {
  holder.__pnlHeldReads?.delete(name);
}
