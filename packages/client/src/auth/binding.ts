import type { ConnectionInfo } from "../generated/models.js";
import type { ProofKey } from "./dpop.js";

/** The API deployment, identities and connection a credential is fixed to. GUIDs are lowercase. */
export interface ConnectionBinding {
  readonly apiBaseUri: string;
  readonly issuer: string;
  readonly resource: string;
  readonly clientId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly clientConnectionId: string;
}

export function sameBinding(left: ConnectionBinding, right: ConnectionBinding): boolean {
  return (
    left.apiBaseUri === right.apiBaseUri &&
    left.issuer === right.issuer &&
    left.resource === right.resource &&
    left.clientId === right.clientId &&
    left.tenantId === right.tenantId &&
    left.actorId === right.actorId &&
    left.clientConnectionId === right.clientConnectionId
  );
}

export function bindingMatches(binding: ConnectionBinding, info: ConnectionInfo): boolean {
  return (
    info.tenantId === binding.tenantId &&
    info.actorId === binding.actorId &&
    info.clientConnectionId === binding.clientConnectionId &&
    info.clientId === binding.clientId &&
    info.resource === binding.resource
  );
}

/** An access token for one request, with its pinned binding. */
export interface Lease {
  readonly token: string;
  readonly binding: ConnectionBinding;
  readonly expiresAt: Date;
  readonly proofKey: ProofKey | undefined;
}

/** Each transport request obtains a lease for its fixed, verified connection. */
export interface Credential {
  acquire(signal: AbortSignal): Promise<Lease>;
}
