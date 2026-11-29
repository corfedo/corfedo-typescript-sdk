import { CorfedoError, CorfedoFailure } from "../errors.js";
import type {
  Advisory,
  AdvisoryPage,
  GetSecurityFinding,
  ListAdvisories,
  ListPackageFindings,
  ListSecurityFindings,
  PackageFindings,
  RepositorySecurityState,
  SecurityFindingDetail,
  SecurityFindingPage,
} from "../generated/models.js";
import { coverage } from "./dependencies.js";
import { type CallOptions, OperationGroup } from "./group.js";

/** The text form of a security finding and its repository's coverage, `SecurityFindingDetail.coverageState`. */
export interface SecurityFindingText {
  readonly text: string;
  readonly coverageState: RepositorySecurityState | (string & {});
}

/**
 * Security findings in the caller's repositories and the advisories behind them. Needs
 * `corfedo:repositories:security:read`. A finding ID is unique within its repository.
 */
export class SecurityOperations extends OperationGroup {
  listFindings(request: ListSecurityFindings, options?: CallOptions): Promise<SecurityFindingPage> {
    return this.transport.post(
      "api/v1/security/findings",
      "listSecurityFindings",
      "ListSecurityFindings",
      request,
      "SecurityFindingPage",
      options,
    );
  }

  /** The text form of `listFindings`: the record text the read tools return. */
  async listFindingsText(request: ListSecurityFindings, options?: CallOptions): Promise<string> {
    const body = { type: "ListSecurityFindings", value: request } as const;
    return (await this.transport.text("POST", "api/v1/security/findings", "listSecurityFindings", body, options)).text;
  }

  /** A finding with its evidence. */
  getFinding(request: GetSecurityFinding, options?: CallOptions): Promise<SecurityFindingDetail> {
    return this.transport.post(
      "api/v1/security/finding",
      "getSecurityFinding",
      "GetSecurityFinding",
      request,
      "SecurityFindingDetail",
      options,
    );
  }

  /** The text form of `getFinding`: the record text the read tools return, with the repository's coverage. */
  async getFindingText(request: GetSecurityFinding, options?: CallOptions): Promise<SecurityFindingText> {
    const body = { type: "GetSecurityFinding", value: request } as const;
    const result = await this.transport.text("POST", "api/v1/security/finding", "getSecurityFinding", body, options);
    return { text: result.text, coverageState: coverage(result.coverage, "getSecurityFinding") };
  }

  /** A package's findings per version. */
  listPackageFindings(request: ListPackageFindings, options?: CallOptions): Promise<PackageFindings> {
    return this.transport.post(
      "api/v1/security/package-findings",
      "listPackageFindings",
      "ListPackageFindings",
      request,
      "PackageFindings",
      options,
    );
  }

  listAdvisories(request: ListAdvisories, options?: CallOptions): Promise<AdvisoryPage> {
    return this.transport.post(
      "api/v1/security/advisories",
      "listAdvisories",
      "ListAdvisories",
      request,
      "AdvisoryPage",
      options,
    );
  }

  /** The text form of `listAdvisories`: the record text the read tools return. */
  async listAdvisoriesText(request: ListAdvisories, options?: CallOptions): Promise<string> {
    const body = { type: "ListAdvisories", value: request } as const;
    return (await this.transport.text("POST", "api/v1/security/advisories", "listAdvisories", body, options)).text;
  }

  /** An advisory by ID or alias, with its affected packages and the caller's affected repositories. */
  async getAdvisory(advisoryId: string, options?: CallOptions): Promise<Advisory> {
    return this.transport.get(advisoryPath(advisoryId), "getAdvisory", "Advisory", options);
  }

  /** The text form of `getAdvisory`: the record text the read tools return. */
  async getAdvisoryText(advisoryId: string, options?: CallOptions): Promise<string> {
    return (await this.transport.text("GET", advisoryPath(advisoryId), "getAdvisory", undefined, options)).text;
  }
}

function advisoryPath(advisoryId: string): string {
  if (typeof advisoryId !== "string" || advisoryId.trim().length === 0)
    throw new CorfedoError(CorfedoFailure.InvalidRequest, "getAdvisory");
  return `api/v1/security/advisories/${encodeURIComponent(advisoryId)}`;
}
