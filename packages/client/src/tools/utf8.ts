// Strict UTF-8 validation that reports where decoding stops, which TextDecoder cannot.

export interface Decoded {
  /** Bytes of valid text before the end, the first NUL or the first invalid sequence. */
  readonly decoded: number;
  /** A code point cut at the end of the bytes was deferred because the file continues. */
  readonly trimmed: boolean;
  /** The bytes are strict UTF-8 without NUL, apart from a deferred tail. */
  readonly supported: boolean;
}

// Bounds of a sequence's second byte by lead byte (RFC 3629): no overlong forms, surrogates or
// code points above U+10FFFF.
function second(lead: number): readonly [number, number] {
  if (lead === 0xe0) return [0xa0, 0xbf];
  if (lead === 0xed) return [0x80, 0x9f];
  if (lead === 0xf0) return [0x90, 0xbf];
  if (lead === 0xf4) return [0x80, 0x8f];
  return [0x80, 0xbf];
}

function length(lead: number): number {
  if (lead < 0x80) return 1;
  if (lead >= 0xc2 && lead <= 0xdf) return 2;
  if (lead >= 0xe0 && lead <= 0xef) return 3;
  if (lead >= 0xf0 && lead <= 0xf4) return 4;
  return 0;
}

/** Decodes strict UTF-8 without NUL; a code point cut at the end is deferred when `mayContinue`. */
export function decodeStrict(content: Uint8Array, mayContinue: boolean): Decoded {
  let index = 0;
  while (index < content.length) {
    const lead = content[index] as number;
    if (lead === 0) return { decoded: index, trimmed: false, supported: false };
    const size = length(lead);
    if (size === 0) return { decoded: index, trimmed: false, supported: false };
    for (let offset = 1; offset < size; offset++) {
      const position = index + offset;
      if (position === content.length) {
        // Every byte so far is a valid prefix: the sequence is cut by the end of the content.
        return { decoded: index, trimmed: mayContinue, supported: mayContinue };
      }
      const [low, high] = offset === 1 ? second(lead) : [0x80, 0xbf];
      const byte = content[position] as number;
      if (byte < low || byte > high) return { decoded: index, trimmed: false, supported: false };
    }
    index += size;
  }
  return { decoded: content.length, trimmed: false, supported: true };
}
