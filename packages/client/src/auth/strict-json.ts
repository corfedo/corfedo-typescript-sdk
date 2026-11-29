// A strict JSON reader for API-key files. JSON.parse keeps the last of duplicate members, so
// this small recursive-descent parser (RFC 8259) rejects them instead.

const maximumDepth = 16;

class StrictJsonError extends Error {}

function fail(): never {
  throw new StrictJsonError("Invalid JSON.");
}

/** Parses JSON text; duplicate object members, trailing content and deep nesting are rejected. */
export function parseStrictJson(text: string): unknown {
  let position = 0;

  const whitespace = () => {
    while (position < text.length && " \t\n\r".includes(text[position] as string)) position++;
  };

  const string = (): string => {
    const end = scanString(text, position);
    const value: unknown = JSON.parse(text.slice(position, end));
    position = end;
    return value as string;
  };

  const value = (depth: number): unknown => {
    if (depth > maximumDepth) fail();
    whitespace();
    const next = text[position];
    if (next === "{") {
      position++;
      const result: Record<string, unknown> = Object.create(null);
      const seen = new Set<string>();
      whitespace();
      if (text[position] === "}") {
        position++;
        return result;
      }
      for (;;) {
        whitespace();
        if (text[position] !== '"') fail();
        const name = string();
        if (seen.has(name)) fail();
        seen.add(name);
        whitespace();
        if (text[position++] !== ":") fail();
        result[name] = value(depth + 1);
        whitespace();
        const separator = text[position++];
        if (separator === "}") return result;
        if (separator !== ",") fail();
      }
    }
    if (next === "[") {
      position++;
      const result: unknown[] = [];
      whitespace();
      if (text[position] === "]") {
        position++;
        return result;
      }
      for (;;) {
        result.push(value(depth + 1));
        whitespace();
        const separator = text[position++];
        if (separator === "]") return result;
        if (separator !== ",") fail();
      }
    }
    if (next === '"') return string();
    const literal = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(
      text.slice(position, position + 64),
    );
    if (literal === null) fail();
    position += literal[0].length;
    return JSON.parse(literal[0]);
  };

  try {
    const result = value(0);
    whitespace();
    if (position !== text.length) fail();
    return result;
  } catch {
    throw new SyntaxError("Invalid JSON.");
  }
}

// Returns the index after the closing quote of the string starting at `start`.
function scanString(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const character = text.charCodeAt(index);
    if (character === 0x22) return index + 1;
    if (character < 0x20) fail();
    index += character === 0x5c ? 2 : 1;
  }
  return fail();
}
