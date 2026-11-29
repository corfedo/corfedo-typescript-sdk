import { CorfedoError, CorfedoFailure } from "../errors.js";
import type { DependencyCoverageState, DependencyPage, ListDependencies } from "../generated/models.js";
import { type CallOptions, OperationGroup } from "./group.js";

/** The text form of a repository's dependency list and its dependency coverage, `DependencyPage.state`. */
export interface DependencyText {
  readonly text: string;
  readonly state: DependencyCoverageState | (string & {});
}

// The X-Corfedo-Coverage header carries the label the JSON body would, known or not; a missing or malformed one is a
// mismatch.
export function coverage(value: string | undefined, operation: string): string {
  if (value === undefined || !/^[A-Za-z]+$/.test(value))
    throw new CorfedoError(CorfedoFailure.ProtocolIncompatible, operation);
  return value;
}

/** A repository's packages at its serving build. Needs `corfedo:repositories:dependencies:read`. */
export class DependencyOperations extends OperationGroup {
  /**
   * One row per package version and kind of use, with its uses by file; `limit` counts rows. A use's `contexts` name the
   * lockfile target frameworks or configurations, workflow job or Dockerfile stage it is limited to, and are empty when
   * the use is in every context of its file.
   */
  list(request: ListDependencies, options?: CallOptions): Promise<DependencyPage> {
    return this.transport.post(
      "api/v1/dependencies",
      "listDependencies",
      "ListDependencies",
      request,
      "DependencyPage",
      options,
    );
  }

  /** The text form of `list`: the record text the read tools return, with the dependency coverage. */
  async listText(request: ListDependencies, options?: CallOptions): Promise<DependencyText> {
    const result = await this.transport.text(
      "POST",
      "api/v1/dependencies",
      "listDependencies",
      { type: "ListDependencies", value: request },
      options,
    );
    return { text: result.text, state: coverage(result.coverage, "listDependencies") };
  }
}
