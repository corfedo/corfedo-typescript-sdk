import { CorfedoError, CorfedoFailure } from "../errors.js";
import type {
  ChangeSavedContext,
  CreateSavedContext,
  SavedContext,
  SavedContextDetail,
  SavedContextList,
} from "../generated/models.js";
import { type CallOptions, OperationGroup } from "./group.js";

const guidPattern = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const emptyGuid = "00000000-0000-0000-0000-000000000000";
const uint64Max = 18_446_744_073_709_551_615n;

/**
 * Saved contexts: named repository lists of the caller or of the workspace. A member's personal
 * context wins over a workspace context of the same name. Changes and deletes name the revision they
 * were based on; a stale revision or a duplicate name fails with the server code `conflict`.
 */
export class ContextOperations extends OperationGroup {
  /** The caller's personal contexts, then the workspace contexts, each ordered by name. */
  list(options?: CallOptions): Promise<SavedContextList> {
    return this.transport.get("api/v1/contexts", "listContexts", "SavedContextList", options);
  }

  /** A context with the repositories the caller can read. */
  async get(contextId: string, options?: CallOptions): Promise<SavedContextDetail> {
    return this.transport.get(path(contextId, "getContext"), "getContext", "SavedContextDetail", options);
  }

  /** Creates a context. Repositories are selected by ID or by exact name. */
  create(request: CreateSavedContext, options?: CallOptions): Promise<SavedContext> {
    return this.transport.send(
      "POST",
      "api/v1/contexts",
      "createContext",
      "CreateSavedContext",
      request,
      "SavedContext",
      201,
      options,
    );
  }

  /** Renames, describes, adds or removes repositories at `request.revision`. An empty description removes it. */
  async change(contextId: string, request: ChangeSavedContext, options?: CallOptions): Promise<SavedContext> {
    return this.transport.send(
      "PATCH",
      path(contextId, "changeContext"),
      "changeContext",
      "ChangeSavedContext",
      request,
      "SavedContext",
      200,
      options,
    );
  }

  /** Deletes a context at `revision`. */
  async delete(contextId: string, revision: bigint, options?: CallOptions): Promise<void> {
    const target = path(contextId, "deleteContext");
    if (typeof revision !== "bigint" || revision < 1n || revision > uint64Max)
      throw new CorfedoError(CorfedoFailure.InvalidRequest, "deleteContext");
    await this.transport.delete(`${target}?revision=${revision}`, "deleteContext", options);
  }
}

function path(contextId: string, operation: string): string {
  if (typeof contextId !== "string" || !guidPattern.test(contextId) || contextId === emptyGuid)
    throw new CorfedoError(CorfedoFailure.InvalidRequest, operation);
  return `api/v1/contexts/${contextId.toLowerCase()}`;
}
