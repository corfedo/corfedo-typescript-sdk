import { CorfedoError, CorfedoFailure } from "../errors.js";
import type { ApiTransport } from "../http/transport.js";

export type { CallOptions } from "../http/transport.js";

export abstract class OperationGroup {
  protected readonly transport: ApiTransport;

  constructor(transport: ApiTransport) {
    this.transport = transport;
  }
}

/** File operations echo the requested path; the repository may come back as its canonical name. */
export function echoes(path: string, operation: string) {
  return (result: { readonly path: string }) => {
    if (result.path !== path) throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
  };
}
