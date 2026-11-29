import type {
  CompletePackages,
  GetPackageUsage,
  ListPackageUses,
  PackageCompletions,
  PackageUsage,
  PackageUsePage,
} from "../generated/models.js";
import { type CallOptions, OperationGroup } from "./group.js";

/** Package names, versions and where packages are used. Needs `corfedo:repositories:dependencies:read`. */
export class PackageOperations extends OperationGroup {
  /**
   * Package names by prefix, an ecosystem's most used packages, or with `name` that package's
   * versions by `versionPrefix` (empty for all of them).
   */
  complete(request: CompletePackages, options?: CallOptions): Promise<PackageCompletions> {
    return this.transport.post(
      "api/v1/packages/complete",
      "completePackages",
      "CompletePackages",
      request,
      "PackageCompletions",
      options,
    );
  }

  /** The text form of `complete`: the record text the read tools return. */
  async completeText(request: CompletePackages, options?: CallOptions): Promise<string> {
    const body = { type: "CompletePackages", value: request } as const;
    return (await this.transport.text("POST", "api/v1/packages/complete", "completePackages", body, options)).text;
  }

  /** How many repositories use a package, per version. */
  getUsage(request: GetPackageUsage, options?: CallOptions): Promise<PackageUsage> {
    return this.transport.post(
      "api/v1/packages/usage",
      "getPackageUsage",
      "GetPackageUsage",
      request,
      "PackageUsage",
      options,
    );
  }

  /**
   * Which repositories use a package, and where: one use per repository, version and kind of use (origin and directness)
   * with its files, their uses' locations and contexts, and their findings. `limit` counts uses. Later pages name the
   * first page's `revision`.
   */
  listUses(request: ListPackageUses, options?: CallOptions): Promise<PackageUsePage> {
    return this.transport.post(
      "api/v1/packages/uses",
      "listPackageUses",
      "ListPackageUses",
      request,
      "PackageUsePage",
      options,
    );
  }

  /** The text form of `listUses`: the record text the read tools return. */
  async listUsesText(request: ListPackageUses, options?: CallOptions): Promise<string> {
    const body = { type: "ListPackageUses", value: request } as const;
    return (await this.transport.text("POST", "api/v1/packages/uses", "listPackageUses", body, options)).text;
  }
}
