/**
 * Gateway 账本仓储 —— 请求/Attempt/usage/账本的完整闭环（W07）。
 *
 * 依据：TRD §5.7、§8（请求流程）、§10（计价结算）。
 * 这是 M2 最核心的仓储：把一次请求的 ai_request → route_candidate → upstream_attempt(s)
 * → usage_event(s) → ledger_line(s) → ledger_transaction 完整幂等写入。
 *
 * 重复结算为 0（M2 DoD）：
 *   - createLedgerTransaction 用 ON CONFLICT DO NOTHING（ai_request_id 唯一约束）
 *   - createUsageEvent 用 ON CONFLICT DO NOTHING（dedup_key 唯一约束）
 *
 * 安全：所有方法只存元数据，绝不接受 messages/prompt/system 正文参数。
 */
import type { Kysely } from "kysely";
import { BillingRulePersistence } from "./billing-rule-persistence.js";
import type { Database } from "../kysely.js";
import type {
  AiRequest,
  ClaimRequestResult,
  CreateAttemptInput,
  CreateLedgerTransactionInput,
  CreateRequestInput,
  CreateUsageLedgerLineInput,
  FinalizeLedgerSettlementInput,
  FinalizeRejectedAttemptSettlementInput,
  LedgerLine,
  LedgerLineInput,
  LedgerTransaction,
  PersistAttemptUsageAccountingInput,
  RouteCandidate,
  UpstreamAttempt,
  UsageEvent,
  UsageInput,
  UsageLedgerLineResult,
} from "./gateway-ledger-types.js";
import {
  createGuardedUpstreamAttempt,
  createUsageLedgerLineAtomically,
  finalizeLedgerSettlementAtomically,
  persistAttemptUsageAccountingAtomically,
} from "./gateway-ledger-settlement.js";
import { finalizeRejectedAttemptSettlementAtomically } from "./gateway-ledger-terminal-rejection.js";
import {
  createGuardedLedgerLine,
  createGuardedLedgerTransactionIfAbsent,
  createGuardedUsageEventIfAbsent,
  updateGuardedAttemptResult,
  updateUnsettledRequestStatus,
  type AttemptResultUpdate,
} from "./gateway-ledger-guarded-writes.js";

export type * from "./gateway-ledger-types.js";

export class GatewayLedgerRepository {
  constructor(private db: Kysely<Database>) {}

  // ===== ai_request =====

  /** 创建请求意图（进入上游前；TRD §8.1 行 524）。 */
  async createRequest(input: CreateRequestInput): Promise<AiRequest> {
    const result = await this.claimRequest(input);
    if (result.kind !== "CREATED") {
      throw new Error(`ai_request claim unexpectedly returned ${result.kind}`);
    }
    return result.request;
  }

  /**
   * 原子认领请求意图。
   *
   * 无幂等键时总是以内部 UUID 新建；有幂等键时由数据库唯一索引保证只有一个
   * 调用者成为 CREATED，其余调用者读取原请求并按指纹区分 REPLAY/CONFLICT。
   */
  async claimRequest(input: CreateRequestInput): Promise<ClaimRequestResult> {
    const inserted = await this.db
      .insertInto("ai_request")
      .values({
        id: input.id,
        enterprise_id: input.enterprise_id,
        principal_id: input.principal_id,
        principal_key_id: input.principal_key_id,
        idempotency_key: input.idempotency_key ?? null,
        client_request_id: input.client_request_id ?? null,
        request_fingerprint: input.request_fingerprint ?? null,
        protocol: input.protocol,
        unified_model: input.unified_model,
        unified_model_id: input.unified_model_id,
        stream: input.stream ?? false,
        status: "IN_PROGRESS",
        client_id: input.client_id ?? null,
        agent_family: input.agent_family ?? "UNKNOWN",
        agent_version: input.agent_version ?? null,
        agent_identity_source: input.agent_identity_source ?? "NONE",
        agent_identity_confidence: input.agent_identity_confidence ?? "UNKNOWN",
        client_identity_rule_version: input.client_identity_rule_version ?? "legacy",
        started_at: new Date(),
      })
      .onConflict((oc) => (
        input.principal_key_id === null
          ? oc
            .columns(["enterprise_id", "principal_id", "idempotency_key"])
            .where("principal_key_id", "is", null)
            .where("idempotency_key", "is not", null)
            .doNothing()
          : oc
            .columns(["principal_key_id", "idempotency_key"])
            .where("idempotency_key", "is not", null)
            .doNothing()
      ))
      .returningAll()
      .executeTakeFirst();
    if (inserted) return { kind: "CREATED", request: inserted };

    // 只有显式业务幂等键才可能走到冲突分支；并发 INSERT 完成后 PostgreSQL
    // 已保证原行可见，不需要应用层锁或二次上游调用。
    let existingQuery = this.db
      .selectFrom("ai_request")
      .selectAll()
      .where("idempotency_key", "=", input.idempotency_key!);
    existingQuery = input.principal_key_id === null
      ? existingQuery
        .where("enterprise_id", "=", input.enterprise_id)
        .where("principal_id", "=", input.principal_id)
        .where("principal_key_id", "is", null)
      : existingQuery.where("principal_key_id", "=", input.principal_key_id);
    const existing = await existingQuery.executeTakeFirstOrThrow();
    return existing.request_fingerprint === input.request_fingerprint
      ? { kind: "REPLAY", request: existing }
      : { kind: "CONFLICT", request: existing };
  }

  async updateRequestStatus(
    id: string,
    status: string,
    errorClassification?: string | null,
    errorCode?: string | null,
  ): Promise<void> {
    await updateUnsettledRequestStatus(this.db, id, status, errorClassification, errorCode);
  }

  /**
   * Key 级并发限制的在途请求计数（TRD §5.3）。
   * claimRequest 已提交自身 IN_PROGRESS 行后才计数（commit-before-count），
   * 并发下至多允许 limit 个通过（fail-closed 可能轻微多拒）。
   * started_at 窗口防崩溃残留永久占用并发位。
   */
  async countInFlightByPrincipalKey(principalKeyId: string, windowMs: number): Promise<number> {
    const cutoff = new Date(Date.now() - windowMs);
    const row = await this.db
      .selectFrom("ai_request")
      .select((eb) => eb.fn.countAll().as("cnt"))
      .where("principal_key_id", "=", principalKeyId)
      .where("status", "=", "IN_PROGRESS")
      .where("started_at", ">", cutoff)
      .executeTakeFirstOrThrow();
    return Number((row as { cnt: bigint | number }).cnt);
  }

  async getRequest(id: string): Promise<AiRequest | undefined> {
    return this.db.selectFrom("ai_request").selectAll().where("id", "=", id).executeTakeFirst();
  }

  // ===== route_candidate =====

  async createRouteCandidate(input: {
    ai_request_id: string;
    enterprise_id: string;
    provider_resource_id: string;
    upstream_model: string;
    priority: number;
    weight: number;
    selected?: boolean;
    /** W12：评分因子快照（归一化值数组，WT-18 可解释）。 */
    score_factors?: Record<string, unknown> | null;
    /** W12：加权总分（0..1，字符串 numeric）。 */
    total_score?: string | null;
    reason_code?: string | null;
  }): Promise<RouteCandidate> {
    return this.db
      .insertInto("route_candidate")
      .values({
        ai_request_id: input.ai_request_id,
        enterprise_id: input.enterprise_id,
        provider_resource_id: input.provider_resource_id,
        upstream_model: input.upstream_model,
        priority: input.priority,
        weight: input.weight,
        selected: input.selected ?? true,
        score_factors: input.score_factors
          ? (JSON.stringify(input.score_factors) as unknown as Record<string, unknown>)
          : null,
        total_score: input.total_score ?? null,
        reason_code: input.reason_code ?? null,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** W12：列出一个请求的全部路由候选快照（含未中选者）。 */
  async listRouteCandidates(requestId: string): Promise<RouteCandidate[]> {
    return this.db
      .selectFrom("route_candidate")
      .selectAll()
      .where("ai_request_id", "=", requestId)
      .orderBy("created_at", "asc")
      .execute();
  }

  // ===== upstream_attempt =====

  async createAttempt(input: CreateAttemptInput): Promise<UpstreamAttempt> {
    return createGuardedUpstreamAttempt(this.db, input);
  }

  async updateAttemptResult(
    id: string,
    update: AttemptResultUpdate,
  ): Promise<void> {
    await updateGuardedAttemptResult(this.db, id, update);
  }

  async listAttempts(requestId: string): Promise<UpstreamAttempt[]> {
    return this.db
      .selectFrom("upstream_attempt")
      .selectAll()
      .where("ai_request_id", "=", requestId)
      .orderBy("attempt_no", "asc")
      .execute();
  }

  // ===== usage_event（幂等：dedup_key 唯一）=====

  /**
   * 创建 usage_event。若 dedup_key 已存在（同一计量事实重放），ON CONFLICT DO NOTHING 不新增。
   * @returns 创建的 usage_event（若已存在则返回 undefined）
   */
  async createUsageEventIfAbsent(input: UsageInput): Promise<UsageEvent | undefined> {
    return createGuardedUsageEventIfAbsent(this.db, input);
  }

  async listUsageEvents(requestId: string): Promise<UsageEvent[]> {
    return this.db
      .selectFrom("usage_event")
      .selectAll()
      .where("ai_request_id", "=", requestId)
      .orderBy("created_at", "asc")
      .execute();
  }

  // ===== ledger_line（不可覆盖明细）=====

  async createLedgerLine(input: LedgerLineInput): Promise<LedgerLine> {
    return createGuardedLedgerLine(this.db, input);
  }

  /** 真实 pipeline 使用：usage 与账本明细原子落库，并可幂等自愈 usage-only。 */
  async createUsageAndLedgerLineIfAbsent(
    input: CreateUsageLedgerLineInput,
  ): Promise<UsageLedgerLineResult> {
    return createUsageLedgerLineAtomically(this.db, input);
  }

  /**
   * 非终态 Attempt 的 usage/ledger 与额度、租约同事务结算。
   * 首次成功以 ledger_line 创建为幂等提交点；重放只核验事实，不重复退额度。
   */
  async persistAttemptUsageAccountingIfAbsent(
    input: PersistAttemptUsageAccountingInput,
  ): Promise<UsageLedgerLineResult> {
    return persistAttemptUsageAccountingAtomically(this.db, input);
  }

  async listLedgerLines(requestId: string): Promise<LedgerLine[]> {
    return this.db
      .selectFrom("ledger_line")
      .selectAll()
      .where("ai_request_id", "=", requestId)
      .orderBy("created_at", "asc")
      .execute();
  }

  // ===== ledger_transaction（幂等：ai_request_id 唯一）=====

  /**
   * 创建结算汇总。若该 ai_request 已有结算（重复请求），ON CONFLICT DO NOTHING 不新增。
   * @returns 创建的汇总（若已存在则返回 undefined）—— 重复结算为 0 的硬保证
   */
  async createLedgerTransactionIfAbsent(
    input: CreateLedgerTransactionInput,
  ): Promise<LedgerTransaction | undefined> {
    return createGuardedLedgerTransactionIfAbsent(this.db, input);
  }

  /** 请求汇总与 terminal status 同事务提交，作为关账 completion barrier。 */
  async finalizeLedgerSettlementIfAbsent(
    input: FinalizeLedgerSettlementInput,
  ): Promise<LedgerTransaction> {
    return finalizeLedgerSettlementAtomically(this.db, input);
  }

  /** 上游前终态拒绝：Attempt、零事实、资源退还及 FAILED 终态一次提交。 */
  async finalizeRejectedAttemptSettlementIfAbsent(
    input: FinalizeRejectedAttemptSettlementInput,
  ): Promise<LedgerTransaction> {
    return finalizeRejectedAttemptSettlementAtomically(this.db, input);
  }

  async getLedgerTransaction(requestId: string): Promise<LedgerTransaction | undefined> {
    return this.db
      .selectFrom("ledger_transaction")
      .selectAll()
      .where("ai_request_id", "=", requestId)
      .executeTakeFirst();
  }

  // Billing APIs remain available on the existing ledger repository.
  async listActiveBillingRules(
    enterpriseId: string, at: Date,
  ): ReturnType<BillingRulePersistence["listActiveBillingRules"]> {
    return new BillingRulePersistence(this.db).listActiveBillingRules(enterpriseId, at);
  }

  async listAllBillingRules(
    enterpriseId: string,
    archived: "exclude" | "only" | "all" = "exclude",
  ): ReturnType<BillingRulePersistence["listAllBillingRules"]> {
    return new BillingRulePersistence(this.db).listAllBillingRules(enterpriseId, archived);
  }

  async createBillingRule(input: Parameters<BillingRulePersistence["createBillingRule"]>[0]) {
    return new BillingRulePersistence(this.db).createBillingRule(input);
  }
}
