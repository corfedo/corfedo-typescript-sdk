import type { ConnectionInfo } from "../generated/models.js";
import { type CallOptions, OperationGroup } from "./group.js";

export class ConnectionOperations extends OperationGroup {
  /** The fixed connection: tenant, actor, client, permissions, repository selection and expiry. */
  get(options?: CallOptions): Promise<ConnectionInfo> {
    return this.transport.get("api/v1/connection", "getConnection", "ConnectionInfo", options);
  }
}
