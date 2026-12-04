import type { PrincipalQuotaPeriodTable, PrincipalQuotaUsageTable } from "./employee-quota-types.js";
import { Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";
import type { CredentialChatProbeTable } from "./repositories/credential-chat-probe.js";
import type { ProviderResourceBalanceRefreshTable } from "./repositories/official-balance-refresh-repository.js";
import type { AdminRoleTable } from "./kysely-admin-tables.js";
import type {
  DeploymentLogEventTable, DeploymentLogTable, OperatingBillEventTable,
  OperatingBillOpeningBalanceTable, OperatingBillPeriodTable,
  OperatingBillRequestProjectAssignmentTable, OperatingBillValueItemTable,
  OperatingBillVersionTable, OperationLogTable, ProviderModelDiscoveryItemTable,
  ProviderModelDiscoveryTable, ProviderModelOnboardingTable, ProviderModelProbeItemTable,
  ProviderModelProbeRunTable, ProviderModelValidationTable,
  ProviderResourceOperatingSnapshotTable,
} from "./kysely-operations-tables.js";
import type {
  ProviderFinanceDuplicateCandidateTable, ProviderFinanceEventTable, ProviderFinanceIdempotencyTable,
  ProviderFinanceLegacyCostResolutionTable, ProviderFinanceReconciliationCaseTable, ProviderFinanceUsageCostDispositionTable,
  ProviderSubscriptionPeriodTable,
} from "./kysely-finance-tables.js";
import type {
  EmployeeModelRuleAssignmentTable, EmployeeModelRuleVersionTable, PrincipalModelManualAuthorizationTable,
} from "./employee-model-rule-types.js";
import type {
  AvailabilityEventTable, AvailabilityRuleTable, AvailabilityRuleVersionTable,
  NotificationDeliveryTable, NotificationEndpointTable, RuntimeNotificationRecipientTable,
} from "./kysely-availability-tables.js";
import type {
  DirectoryImportItemTable, DirectoryImportRunTable, DirectoryPersonExternalIdentityTable,
  DirectoryPersonTable, DirectorySourceTable, OrganizationMembershipTable, OrganizationUnitTable,
} from "./kysely-directory-tables.js";
import type { ProviderQuotaWindowTable } from "./provider-quota-window-types.js";
import type {
  OperatingBillResourceConfirmationTable, ProjectDepartmentAssignmentTable,
  ProviderResourceOperatingSyncAttemptTable, RequestAttributionSnapshotTable,
  UsageAggregateBucketStateTable, UsageAggregateDirtyBucketTable, UsageBucketAggregateTable,
} from "./kysely-w20-tables.js";
import type {
  AdminSessionTable, AdminUserTable, EmployeeLoginTable, EnterpriseTable,
  KyselyMigrationLockTable, KyselyMigrationTable, PrincipalAccessConfigStateTable,
  PrincipalAccessIdempotencyTable, PrincipalGrantTable, PrincipalKeyTable,
  PrincipalProviderDisabledModelTable, PrincipalTable, QuotaCounterTable,
} from "./kysely-core-tables.js";
import type {
  AlertEventTable, ConcurrencyLeaseTable, DispatchDecisionTable, DispatchPolicyTable,
  ProviderResourceMonthlyBudgetTable, ProviderResourceTable, ProviderTable,
  ReconciliationDiscrepancyTable, ReconciliationRunTable, ResourceStatusEventTable, SupplyForecastTable,
} from "./kysely-resource-tables.js";
import type {
  AiRequestTable, BillingRuleTable, HistoricalImportRunItemTable, HistoricalImportRunTable, LedgerLineTable, LedgerTransactionTable, ModelRouteTable,
  PrincipalAgentExpectationTable, RouteCandidateTable, UnifiedModelTable, UpstreamAttemptTable,
  UsageEventTable,
} from "./kysely-ledger-tables.js";
import type {
  EmployeeProjectAllocationPolicyTable, EmployeeProjectAllocationRuleTable,
  OperatingBillProjectAllocationRefTable, ProjectAccountingProfileVersionTable,
  ProjectAllocationDirtyTable, ProjectAllocationLineTable, ProjectAllocationPeriodTable,
  ProjectAllocationResourceResidualTable, ProjectAllocationRunTable,
  ProjectAllocationScanWatermarkTable, ProjectMembershipRevisionTable, ProjectMembershipTable,
} from "./kysely-allocation-tables.js";
import type {
  ProviderFinanceActivationAttemptTable, ProviderFinanceActivationQuiescenceTable,
  ProviderResourceFinanceStateTable,
} from "./kysely-finance-activation-tables.js";
import type {
  SpaceAuthInvalidationBarrierTable,
  SpaceCampaignPeriodCapTable,
  SpaceCircuitBreakerTable,
  SpaceEntitlementAdjustmentTable,
  SpaceEntitlementClaimIdempotencyTable,
  SpaceEntitlementPeriodTable,
  SpaceGatewayIdempotencyTable,
  SpaceOperatingBudgetPeriodTable,
  SpacePrincipalBindingTable,
  SpaceProviderIsolationPolicyTable,
  SpaceRolloutAllowlistTable,
  SpaceUnifiedBudgetReservationTable,
  SpaceUsageAttemptTable,
} from "./kysely-space-tables.js";

export type * from "./kysely-operations-tables.js";
export type * from "./employee-model-rule-types.js";
export type * from "./kysely-availability-tables.js";
export type * from "./kysely-directory-tables.js";
export type * from "./provider-quota-window-types.js";
export type * from "./kysely-w20-tables.js";
export type * from "./kysely-finance-tables.js";
export type * from "./kysely-finance-activation-tables.js";
export type * from "./kysely-core-tables.js";
export type * from "./kysely-resource-tables.js";
export type * from "./kysely-ledger-tables.js";
export type * from "./kysely-allocation-tables.js";
export type * from "./kysely-space-tables.js";

export interface Database {
  principal_quota_period: PrincipalQuotaPeriodTable;
  principal_quota_usage: PrincipalQuotaUsageTable;
  credential_chat_probe: CredentialChatProbeTable;
  provider_resource_balance_refresh: ProviderResourceBalanceRefreshTable;
  admin_role: AdminRoleTable;
  kysely_migration: KyselyMigrationTable; kysely_migration_lock: KyselyMigrationLockTable;
  _w01_baseline_probe: { id: number; note: string | null; created_at: Date };
  enterprise: EnterpriseTable; admin_user: AdminUserTable; admin_session: AdminSessionTable;
  employee_login: EmployeeLoginTable; principal: PrincipalTable;
  principal_agent_expectation: PrincipalAgentExpectationTable; person: DirectoryPersonTable;
  person_external_identity: DirectoryPersonExternalIdentityTable; directory_source: DirectorySourceTable;
  organization_unit: OrganizationUnitTable; organization_membership: OrganizationMembershipTable;
  directory_import_run: DirectoryImportRunTable; directory_import_item: DirectoryImportItemTable;
  principal_key: PrincipalKeyTable; principal_grant: PrincipalGrantTable;
  principal_access_idempotency: PrincipalAccessIdempotencyTable;
  principal_access_config_state: PrincipalAccessConfigStateTable;
  principal_provider_disabled_model: PrincipalProviderDisabledModelTable;
  employee_model_rule_version: EmployeeModelRuleVersionTable;
  employee_model_rule_assignment: EmployeeModelRuleAssignmentTable;
  principal_model_manual_authorization: PrincipalModelManualAuthorizationTable;
  quota_counter: QuotaCounterTable; concurrency_lease: ConcurrencyLeaseTable;
  supply_forecast: SupplyForecastTable; dispatch_policy: DispatchPolicyTable;
  dispatch_decision: DispatchDecisionTable; reconciliation_run: ReconciliationRunTable;
  reconciliation_discrepancy: ReconciliationDiscrepancyTable; alert_event: AlertEventTable;
  availability_rule: AvailabilityRuleTable; availability_rule_version: AvailabilityRuleVersionTable;
  availability_event: AvailabilityEventTable; notification_endpoint: NotificationEndpointTable;
  notification_delivery: NotificationDeliveryTable; runtime_notification_recipient: RuntimeNotificationRecipientTable; provider: ProviderTable;
  provider_resource: ProviderResourceTable; provider_resource_monthly_budget: ProviderResourceMonthlyBudgetTable;
  provider_resource_operating_snapshot: ProviderResourceOperatingSnapshotTable;
  provider_resource_operating_sync_attempt: ProviderResourceOperatingSyncAttemptTable;
  provider_finance_event: ProviderFinanceEventTable; provider_subscription_period: ProviderSubscriptionPeriodTable;
  provider_finance_reconciliation_case: ProviderFinanceReconciliationCaseTable;
  provider_finance_idempotency: ProviderFinanceIdempotencyTable;
  provider_finance_duplicate_candidate: ProviderFinanceDuplicateCandidateTable;
  provider_finance_legacy_cost_resolution: ProviderFinanceLegacyCostResolutionTable;
  provider_finance_usage_cost_disposition: ProviderFinanceUsageCostDispositionTable;
  provider_finance_activation_attempt: ProviderFinanceActivationAttemptTable;
  provider_finance_activation_quiescence: ProviderFinanceActivationQuiescenceTable;
  provider_resource_finance_state: ProviderResourceFinanceStateTable;
  provider_quota_window: ProviderQuotaWindowTable; provider_model_discovery: ProviderModelDiscoveryTable;
  provider_model_discovery_item: ProviderModelDiscoveryItemTable;
  provider_model_onboarding: ProviderModelOnboardingTable; provider_model_validation: ProviderModelValidationTable;
  provider_model_probe_run: ProviderModelProbeRunTable;
  provider_model_probe_item: ProviderModelProbeItemTable;
  resource_status_event: ResourceStatusEventTable; unified_model: UnifiedModelTable; model_route: ModelRouteTable;
  ai_request: AiRequestTable; historical_import_run: HistoricalImportRunTable; historical_import_run_item: HistoricalImportRunItemTable; route_candidate: RouteCandidateTable; upstream_attempt: UpstreamAttemptTable;
  usage_event: UsageEventTable; ledger_line: LedgerLineTable; billing_rule: BillingRuleTable;
  ledger_transaction: LedgerTransactionTable; usage_bucket_aggregate: UsageBucketAggregateTable;
  usage_aggregate_dirty_bucket: UsageAggregateDirtyBucketTable;
  usage_aggregate_bucket_state: UsageAggregateBucketStateTable;
  project_department_assignment: ProjectDepartmentAssignmentTable;
  request_attribution_snapshot: RequestAttributionSnapshotTable; operation_log: OperationLogTable;
  deployment_log: DeploymentLogTable; deployment_log_event: DeploymentLogEventTable;
  operating_bill_period: OperatingBillPeriodTable; operating_bill_value_item: OperatingBillValueItemTable;
  operating_bill_version: OperatingBillVersionTable; operating_bill_event: OperatingBillEventTable;
  operating_bill_request_project_assignment: OperatingBillRequestProjectAssignmentTable;
  operating_bill_opening_balance: OperatingBillOpeningBalanceTable;
  operating_bill_resource_confirmation: OperatingBillResourceConfirmationTable;
  project_accounting_profile_version: ProjectAccountingProfileVersionTable;
  project_membership: ProjectMembershipTable;
  project_membership_revision: ProjectMembershipRevisionTable;
  employee_project_allocation_policy: EmployeeProjectAllocationPolicyTable;
  employee_project_allocation_rule: EmployeeProjectAllocationRuleTable;
  project_allocation_run: ProjectAllocationRunTable;
  project_allocation_line: ProjectAllocationLineTable;
  project_allocation_period: ProjectAllocationPeriodTable;
  project_allocation_dirty: ProjectAllocationDirtyTable;
  project_allocation_scan_watermark: ProjectAllocationScanWatermarkTable;
  project_allocation_resource_residual: ProjectAllocationResourceResidualTable;
  operating_bill_project_allocation_ref: OperatingBillProjectAllocationRefTable;
  space_principal_binding: SpacePrincipalBindingTable;
  space_rollout_allowlist: SpaceRolloutAllowlistTable;
  space_campaign_period_cap: SpaceCampaignPeriodCapTable;
  space_entitlement_claim_idempotency: SpaceEntitlementClaimIdempotencyTable;
  space_entitlement_period: SpaceEntitlementPeriodTable;
  space_operating_budget_period: SpaceOperatingBudgetPeriodTable;
  space_provider_isolation_policy: SpaceProviderIsolationPolicyTable;
  space_gateway_idempotency: SpaceGatewayIdempotencyTable;
  space_usage_attempt: SpaceUsageAttemptTable;
  space_entitlement_adjustment: SpaceEntitlementAdjustmentTable;
  space_circuit_breaker: SpaceCircuitBreakerTable;
  space_auth_invalidation_barrier: SpaceAuthInvalidationBarrierTable;
  space_unified_budget_reservation: SpaceUnifiedBudgetReservationTable;
}

export function createKysely(databaseUrl?: string): Kysely<Database> {
  const url = databaseUrl ?? process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required (set in .env or process.env)");
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url }) }) });
}
