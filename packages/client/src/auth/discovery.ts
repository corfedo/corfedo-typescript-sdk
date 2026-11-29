import { CorfedoError, CorfedoFailure } from "../errors.js";
import { discard } from "../http/bounded-body.js";
import { validateBase, validateIdentity } from "../http/endpoint-policy.js";
import { type Fetch, mediaType, readBody, send, withDeadline } from "../http/transport.js";

const operation = "discoverAuthentication";
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Public authentication configuration advertised by the selected workspace. */
export interface AuthenticationDiscovery {
  readonly issuer: string;
  readonly resource: string;
}

/** GET api/v1/authentication without credentials; metadata is bounded to 16 KiB. */
export function discover(
  apiBaseUri: string,
  fetchImpl: Fetch,
  timeout: number,
  caller: AbortSignal | undefined,
): Promise<AuthenticationDiscovery> {
  validateBase(apiBaseUri);
  return withDeadline(timeout, operation, caller, async (signal) => {
    const response = await send(
      fetchImpl,
      `${apiBaseUri}api/v1/authentication`,
      { method: "GET", headers: { accept: "application/json", "accept-encoding": "identity" }, signal },
      operation,
    );
    let body: Uint8Array;
    try {
      const statusCode = response.status;
      if (statusCode === 404) throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation, { statusCode });
      if (statusCode === 502 || statusCode === 503 || statusCode === 504)
        throw new CorfedoError(CorfedoFailure.ServiceUnavailable, operation, { statusCode });
      if (statusCode !== 200 || mediaType(response) !== "application/json" || response.headers.has("content-encoding"))
        throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation, { statusCode });
      body = await readBody(response, 16 * 1024, operation, signal);
    } finally {
      await discard(response);
    }
    let discovery: AuthenticationDiscovery;
    try {
      const document: unknown = JSON.parse(strictUtf8.decode(body));
      const { issuer, resource } = document as Record<string, unknown>;
      if (typeof issuer !== "string" || typeof resource !== "string") throw new TypeError();
      validateIdentity(issuer);
      validateIdentity(resource);
      discovery = { issuer, resource };
    } catch {
      throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
    }
    // The issuer is the workspace's current address; a previous address keeps working but should be replaced.
    if (discovery.issuer !== apiBaseUri)
      process.emitWarning(
        `The Corfedo workspace at ${apiBaseUri} is now at ${discovery.issuer}; update the configured address.`,
        { code: "CORFEDO_WORKSPACE_MOVED" },
      );
    return discovery;
  });
}
