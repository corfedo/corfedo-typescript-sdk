// Validation of the API base URL and the discovered issuer and resource identities.

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects.
const controlOrSpace = /[\u0000- \u007f-\u009f\s]/u;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects.
const control = /[\u0000-\u001f\u007f-\u009f]/u;

function authority(value: string): string {
  return value.slice(value.indexOf("//") + 2).split(/[/?#]/, 1)[0] ?? "";
}

function parse(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Requires an HTTPS deployment prefix ending in a slash, without user info, query or fragment. */
export function validateBase(value: string): void {
  const url = typeof value === "string" ? parse(value) : undefined;
  if (
    url === undefined ||
    url.protocol !== "https:" ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    authority(value).includes("@") ||
    value.includes("?") ||
    value.includes("#") ||
    !url.pathname.endsWith("/") ||
    !value.endsWith("/") ||
    value.includes("\\") ||
    value.includes("%") ||
    value.split("/").some((segment) => segment === "." || segment === "..") ||
    controlOrSpace.test(value)
  )
    throw new TypeError("API base must be an HTTPS deployment prefix ending in slash.");
}

/** Requires an explicit HTTPS issuer or resource identifier. */
export function validateIdentity(value: string): void {
  const url = typeof value === "string" ? parse(value) : undefined;
  if (
    url === undefined ||
    url.protocol !== "https:" ||
    url.hostname === "" ||
    url.username !== "" ||
    url.password !== "" ||
    authority(value).includes("@") ||
    value.includes("?") ||
    value.includes("#") ||
    value.includes("\\") ||
    control.test(value)
  )
    throw new TypeError("Issuer and resource must be explicit HTTPS identifiers.");
}
