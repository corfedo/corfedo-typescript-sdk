import { CorfedoError, CorfedoFailure } from "../errors.js";
import type { RepositoryPage } from "../generated/models.js";
import { type CallOptions, OperationGroup } from "./group.js";

export interface ListRepositories {
  /** Page size, 1–100; default 25. */
  readonly limit?: number;
  /** The previous page's `nextCursor`. */
  readonly cursor?: string;
}

export class RepositoryOperations extends OperationGroup {
  /** One page of the repositories this connection can read. */
  list(request: ListRepositories = {}, options?: CallOptions): Promise<RepositoryPage> {
    const { limit = 25, cursor } = request;
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100 ||
      (cursor !== undefined && (typeof cursor !== "string" || cursor === ""))
    )
      return Promise.reject(new CorfedoError(CorfedoFailure.InvalidRequest, "listRepositories"));
    let path = `api/v1/repositories?limit=${limit}`;
    if (cursor !== undefined) path += `&cursor=${encodeURIComponent(cursor)}`;
    return this.transport.get(path, "listRepositories", "RepositoryPage", options);
  }
}
