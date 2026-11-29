// Server-sent event reader over a fetch body: event size bound, idle timeout and strict UTF-8.
import { CorfedoError, CorfedoFailure } from "../errors.js";

export interface ServerSentEvent {
  readonly event: string;
  readonly data: string;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lf = 0x0a;
const cr = 0x0d;

/**
 * Yields the events of a `text/event-stream` body. A read fails with `TransportFailure` when
 * nothing arrives, heartbeats included, within `idleTimeout` milliseconds or when the body breaks,
 * and with `ResponseTooLarge` when one event, its comment lines included, exceeds
 * `maximumEventBytes`. Ending the iteration cancels the body.
 */
export async function* readEvents(
  body: ReadableStream<Uint8Array>,
  maximumEventBytes: number,
  idleTimeout: number,
  operation: string,
  signal: AbortSignal | undefined,
): AsyncGenerator<ServerSentEvent> {
  const reader = body.getReader();
  let line: Uint8Array[] = [];
  let lineBytes = 0;
  let eventBytes = 0;
  let afterCarriageReturn = false;
  let event = "";
  let data: string[] | undefined;
  try {
    for (;;) {
      const chunk = await read(reader, idleTimeout, operation, signal);
      if (chunk === undefined) return;
      let start = 0;
      for (let index = 0; index < chunk.byteLength; index++) {
        const value = chunk[index];
        if (value !== lf && value !== cr) continue;
        const skip = value === lf && afterCarriageReturn && index === start && lineBytes === 0;
        afterCarriageReturn = value === cr;
        if (skip) {
          start = index + 1;
          continue;
        }
        line.push(chunk.subarray(start, index));
        lineBytes += index - start;
        start = index + 1;
        eventBytes += lineBytes;
        if (eventBytes > maximumEventBytes) throw new CorfedoError(CorfedoFailure.ResponseTooLarge, operation);
        const text = decode(line, lineBytes, operation);
        line = [];
        lineBytes = 0;
        if (text.length === 0) {
          // A blank line ends an event; one without data is not dispatched.
          if (data !== undefined) yield { event: event.length === 0 ? "message" : event, data: data.join("\n") };
          event = "";
          data = undefined;
          eventBytes = 0;
          continue;
        }
        if (text.startsWith(":")) continue;
        const colon = text.indexOf(":");
        const field = colon < 0 ? text : text.slice(0, colon);
        let fieldValue = colon < 0 ? "" : text.slice(colon + 1);
        if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
        if (field === "event") event = fieldValue;
        else if (field === "data") {
          data ??= [];
          data.push(fieldValue);
        }
      }
      if (start < chunk.byteLength) {
        afterCarriageReturn = false;
        line.push(chunk.slice(start));
        lineBytes += chunk.byteLength - start;
        if (eventBytes + lineBytes > maximumEventBytes)
          throw new CorfedoError(CorfedoFailure.ResponseTooLarge, operation);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function decode(parts: Uint8Array[], length: number, operation: string): string {
  const bytes = parts.length === 1 ? (parts[0] as Uint8Array) : new Uint8Array(length);
  if (parts.length !== 1) {
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.byteLength;
    }
  }
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
  }
}

// Reads the next chunk; undefined at the end of the body. Caller cancellation keeps the signal's reason.
async function read(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeout: number,
  operation: string,
  signal: AbortSignal | undefined,
): Promise<Uint8Array | undefined> {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CorfedoError(CorfedoFailure.TransportFailure, operation)), idleTimeout);
    abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });
  try {
    const { done, value } = await Promise.race([reader.read(), stopped]);
    return done ? undefined : value;
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof CorfedoError) throw error;
    throw new CorfedoError(CorfedoFailure.TransportFailure, operation);
  } finally {
    clearTimeout(timer);
    if (abort !== undefined) signal?.removeEventListener("abort", abort);
  }
}
