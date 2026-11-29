import type { CodeSearchPage, SearchCode } from "../generated/models.js";
import { type CallOptions, OperationGroup } from "./group.js";

export class SearchOperations extends OperationGroup {
  /** Searches code with the query syntax and returns the most relevant results first, a page at a time. */
  search(request: SearchCode, options?: CallOptions): Promise<CodeSearchPage> {
    return this.transport.post("api/v1/search", "searchCode", "SearchCode", request, "CodeSearchPage", options);
  }
}
