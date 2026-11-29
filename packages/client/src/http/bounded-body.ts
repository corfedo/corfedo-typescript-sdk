import { CorfedoError, CorfedoFailure } from "../errors.js";

const digits = /^[0-9]+$/;

/**
 * Reads the undecoded body with a byte cap. A declared length above the cap is too large; a
 * declared length that differs from the bytes received is protocol-incompatible.
 */
export async function readBounded(
  response: Response,
  limit: number,
  operation: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const declaredText = response.headers.get("content-length");
  let declared: number | undefined;
  if (declaredText !== null) {
    if (!digits.test(declaredText)) throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
    declared = Number(declaredText);
    if (declared > limit) throw new CorfedoError(CorfedoFailure.ResponseTooLarge, operation);
  }
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (response.body !== null) {
    const reader = response.body.getReader();
    // Cancelling the reader ends a pending read even when the fetch implementation ignores the signal.
    const abort = () => void reader.cancel().catch(() => {});
    signal?.addEventListener("abort", abort, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        signal?.throwIfAborted();
        if (done) break;
        length += value.byteLength;
        if (length > limit) throw new CorfedoError(CorfedoFailure.ResponseTooLarge, operation);
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  if (declared !== undefined && declared !== length)
    throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** Releases an unread response body. */
export async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The connection is closed either way.
  }
}
