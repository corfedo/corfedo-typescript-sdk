// Connection inspection that verifies acquired tokens against their binding.
import { CorfedoError, CorfedoFailure } from "../errors.js";
import type { ConnectionInfo } from "../generated/models.js";
import { ApiTransport, type Fetch } from "../http/transport.js";
import type { ClientBounds } from "../options.js";
import type { ConnectionBinding, Lease } from "./binding.js";
import { TokenSet } from "./oauth.js";

/** GET api/v1/connection with the tokens; DPoP binding must match the proof key. */
export async function inspectConnection(
  binding: ConnectionBinding,
  tokens: TokenSet,
  bounds: ClientBounds,
  fetchImpl: Fetch,
  signal: AbortSignal | undefined,
): Promise<ConnectionInfo> {
  const lease: Lease = {
    token: tokens.accessToken,
    binding,
    expiresAt: tokens.expiresAt,
    proofKey: tokens.proofKey,
  };
  const transport = new ApiTransport(binding.apiBaseUri, { acquire: async () => lease }, bounds, fetchImpl);
  const info = await transport.get("api/v1/connection", "getConnection", "ConnectionInfo", { signal });
  if (info.dpopBound !== (tokens.proofKey !== undefined))
    throw new CorfedoError(CorfedoFailure.ConnectionMismatch, "getConnection");
  return info;
}

/** Bounds token expiry by the server connection's expiry. */
export function verified(tokens: TokenSet, info: ConnectionInfo): TokenSet {
  if (info.expiresAt.getTime() <= Date.now())
    throw new CorfedoError(CorfedoFailure.AuthenticationRequired, "getConnection");
  const expiresAt = tokens.expiresAt < info.expiresAt ? tokens.expiresAt : info.expiresAt;
  return new TokenSet(tokens.accessToken, tokens.refreshToken, expiresAt, tokens.proofKey);
}
