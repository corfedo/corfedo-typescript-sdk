import { inspect } from "node:util";
import { validateBase, validateIdentity } from "../http/endpoint-policy.js";
import type { ConnectionBinding } from "./binding.js";
import type { ProofKey } from "./dpop.js";

const emptyGuid = "00000000-0000-0000-0000-000000000000";
const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const lower = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : (value as string));

/** A human session. The SDK does not persist it; the consumer owns its storage. */
export class CorfedoCredentials {
  readonly binding: ConnectionBinding;
  readonly accessToken: string;
  readonly expiresAt: Date;
  readonly refreshToken: string | undefined;
  /** The DPoP proof key the tokens are bound to; keep it with the session. */
  readonly proofKey: ProofKey | undefined;

  constructor(init: {
    readonly binding: ConnectionBinding;
    readonly accessToken: string;
    readonly expiresAt: Date;
    readonly refreshToken?: string | undefined;
    readonly proofKey?: ProofKey | undefined;
  }) {
    const binding = init.binding;
    this.binding = Object.freeze({
      ...binding,
      tenantId: lower(binding.tenantId),
      actorId: lower(binding.actorId),
      clientConnectionId: lower(binding.clientConnectionId),
    });
    this.accessToken = init.accessToken;
    this.expiresAt = new Date(init.expiresAt.getTime());
    this.refreshToken = init.refreshToken;
    this.proofKey = init.proofKey;
  }

  toString(): string {
    return "[credentials redacted]";
  }

  toJSON(): string {
    return this.toString();
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

/** Requires a complete fixed session binding with lowercase GUIDs and an access token. */
export function validateSession(credentials: CorfedoCredentials): void {
  const binding = credentials.binding;
  validateBase(binding.apiBaseUri);
  validateIdentity(binding.issuer);
  validateIdentity(binding.resource);
  const guids = [binding.tenantId, binding.actorId, binding.clientConnectionId];
  if (
    typeof binding.clientId !== "string" ||
    binding.clientId.trim() === "" ||
    guids.some((guid) => typeof guid !== "string" || !guidPattern.test(guid) || guid === emptyGuid) ||
    typeof credentials.accessToken !== "string" ||
    credentials.accessToken === "" ||
    Number.isNaN(credentials.expiresAt.getTime())
  )
    throw new TypeError("A complete fixed session binding is required.");
}
