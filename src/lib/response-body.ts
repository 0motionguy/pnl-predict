/**
 * SHIM for the host app's bounded response reader (the faucet, the human check and the Hyperliquid read use it): read
 * an upstream body without buffering past the caller's byte ceiling or waiting past the caller's deadline.
 */

export type ReadBoundedOptions = {
  /** The caller's deadline. When it fires mid-body the reader is cancelled and the read rejects with an `AbortError`. */
  signal?: AbortSignal;
};

function abortError(): DOMException {
  return new DOMException("The response body was not read: the caller's deadline passed.", "AbortError");
}

export async function readBoundedResponse(response: Response, maxBytes: number, options: ReadBoundedOptions = {}): Promise<{ text: string; truncated: boolean }> {
  const { signal } = options;
  if (signal?.aborted) {
    void response.body?.cancel(signal.reason).catch(() => {});
    throw abortError();
  }
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  const onAbort = () => void reader.cancel(signal?.reason).catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      // Checked after every read: a cancelled reader's pending read resolves `{ done: true }`, like a clean end.
      if (signal?.aborted) throw abortError();
      if (done) return { text: text + decoder.decode(), truncated: false };
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return { text, truncated: true };
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

export type BoundedJsonResult = { ok: true; value: unknown } | { ok: false; reason: "invalid" | "too_large" };

export async function readBoundedJsonResponse(response: Response, maxBytes: number, options: ReadBoundedOptions = {}): Promise<BoundedJsonResult> {
  const body = await readBoundedResponse(response, maxBytes, options);
  if (body.truncated) return { ok: false, reason: "too_large" };
  try {
    return { ok: true, value: JSON.parse(body.text) as unknown };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}
