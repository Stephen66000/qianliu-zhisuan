# C0 合同 03：个人总盘、企业保护、UNKNOWN 核销、熔断、重试与共享契约（任务 8.4 & 8.5，关闭 D7 & D8）

- **文档状态**：C0 合同基线（2026-12-02）
- **所属仓库**：`/Users/stephen/Projects/qianliu-zhisuan-source`（供 C1–C4 三仓直接按契约实现）
- **唯一施工基线**：`_knowledge_base/仟流Space账号与月度权益OpenSpec审核-2026年12月/` 下的 `补充审核记录-R2.md`、`openspec/changes/review-space-account-and-monthly-entitlements/design.md`（§7–§9 & D7–D8）、`tasks.md`（8.4–8.5）、`specs/space-monthly-entitlements/spec.md`（`C-OPEN`）、`specs/space-usage-accounting/spec.md`（`C-ATTEMPT`、`C-DISPATCH`、`C-SETTLE`、`C-LEDGER`、`C-POOL`、`C-RESOLUTION`、`C-BREAKER`、`C-REPLAY`）。

---

## 1. D7 开放门禁、个人总盘与企业池保护（任务 8.4 / `C-OPEN`, `C-POOL`）

### 1.1 `C-OPEN` 开放控制与原子发放名额门禁

`C-OPEN` 控制“谁能领、本月最多给多少账号发权益”，**与“实际消费运营预算（`C-POOL`）”严格分离**：

| 配置键 / 表字段 | 类型与默认 | 约束与语义（Fail-Closed） |
| --- | --- | --- |
| `SPACE_CONSUMPTION_ENABLED` | `boolean`（默认 `false`） | C 消费总开关（`C-ROLLBACK`）；设为 `false` 时停止新个人消费与新领取，保留在途结算与 `UNKNOWN` 恢复 |
| `SPACE_ENTITLEMENT_OPEN` | `boolean`（默认 `false`） | 领取公开/灰度准入总开关；缺配置或为 `false` 时直接拒绝新领取（`403 ENTITLEMENT_NOT_OPEN`），**保留已发权益与继续消费能力** |
| `SPACE_ENTITLEMENT_GRAYSCALE_MODE` | `'allowlist' \| 'all'`（默认 `'allowlist'`） | `allowlist` 仅允许命中共存灰度名单表 `space_rollout_allowlist(issuer, account_id)` 的账号领取；灰度外返 `403 ENTITLEMENT_NOT_IN_ROLLOUT` |
| `SPACE_MONTHLY_CLAIM_ACCOUNT_CAP` | 正整数（无默认，**开启 `SPACE_ENTITLEMENT_OPEN=true` 时必填**） | **单位：账号数 / 自然月（`Asia/Shanghai` `YYYY-MM`）**。因采用单按钮两品牌原子授予，每 `1` 个名额 = `1` 个账号当月授予 `100M DeepSeek + 100M 智谱`（合计 `200M RAW_TOKEN` 承诺赠额）。缺配置、0 或无限占位均 fail-closed 拒绝开启 |
| `space_campaign_period_cap` | DB 周期计数表 | `(campaign_id, period_month, cap_accounts, claimed_accounts)`；领取事务内以行锁 `claimed_accounts < cap_accounts` 原子递增 `+1`，并发争用最后 1 个名额**绝不超发、绝不产生半份** |

- **错误码区分**：达到 `SPACE_MONTHLY_CLAIM_ACCOUNT_CAP` 时返回 **`409 ENTITLEMENT_OPEN_CAP_REACHED`**（语义“本期发放名额暂满”），**严禁**误报为用户个人额度耗尽（`429 QUOTA_EXHAUSTED`）；被拒者 A/B 身份仍有效。

### 1.2 `C-POOL` `PERSONAL` 运营总盘预算与独立并发限流

单账号 1 亿 Token 是用户权益上限，**不是平台运营成本上限**。智算必须维护独立于企业账户的 `PERSONAL` 运营总盘（`space_operating_pool` / `space_operating_budget_period`）：

1. **计量单位与硬预算（禁止 Token 换算充数）**：
   - `PERSONAL` 总盘预算按**真实资源结算单位**记账，绝不用个人 `RAW_TOKEN` 直接替代人民币或套餐份额：
     - **现金等价成本维（`CNY_MICRO`，1 元 = `1,000,000` 微元）**：用于 DeepSeek `API` 模式与智谱 `API` 模式按实仓计价规则计算的真实或保守成本；
     - **套餐资源配额维（`PLAN_QUOTA`）**：用于智谱 `CODING_PLAN` 等按 Prompt/窗口计量的上游套餐池。
   - **必填硬预算配置（缺配置或存储不可用则 fail-closed 停止个人新 `attempt`）**：
     - `PERSONAL_DAILY_COST_CAP_CNY_MICRO`（日总现金风险上限，正整数）
     - `PERSONAL_MONTHLY_COST_CAP_CNY_MICRO`（月总现金风险上限，正整数，且 `>=` 日上限）
     - 分品牌/模式分项上限（如 `PERSONAL_DEEPSEEK_DAILY_CAP_CNY_MICRO`、`PERSONAL_ZHIPU_DAILY_CAP_CNY_MICRO`、`PERSONAL_ZHIPU_DAILY_PLAN_QUOTA_CAP`）
     - `PERSONAL_MAX_CONCURRENCY`（个人总并发槽位上限，正整数）
     - `PERSONAL_RPM_LIMIT`（个人总每分钟请求上限，正整数）
     - `PERSONAL_MAX_QUEUE_DEPTH`（独立排队上限，正整数；首版个人请求超出并发默认直接快速拒绝或受控短排，不无限堆积）
2. **总盘未决风险贯穿公式（跨日 / 跨月不归零）**：
   - 任一时刻，总盘有效风险占用 =
     `settled_actual_cost`（窗口内已结算真实成本）
     `+ active_reserved_conservative_cost`（当前在途 `held` 预占的保守资源成本上界）
     `+ unresolved_unknown_conservative_cost`（全历史尚未核销结案的 `unverifiable_unknown` / `pending` 保守成本上界）
     `+ absorbed_writeoff_risk_cost`（已执行 `written_off_operator_absorbed` 核销但仍在风险统计窗口内的运营吸收成本，如跨日/跨月保留尚未对账消缺的历史核销风险）
   - **硬约束**：跨日 `00:00` 或跨月 `1 日 00:00`（`Asia/Shanghai`）切换窗口时，**旧窗口遗留的在途预占、`UNKNOWN` 与运营承担风险必须继续计入当前有效总盘风险门禁**，绝不因窗口切换归零；新 `attempt` 仅扣减对应保守成本增量，多账号/换 Key/换模型路由均无法绕过。
3. **总盘暂停行为**：
   - 触及总盘预算、并发/RPM 限流或总盘存储不可用时：
     - Gateway 返回 **`503 PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE`**（附 `Retry-After`）；
     - Space `/api/v1/entitlements` 展示 `service_status = "pool_paused"`（页面显示“个人体验服务暂不可用”）与**用户真实保留余额**，**绝不删除已领记录、绝不误报“个人已耗尽”、绝不要求购买、恢复后不重新赠送**。

### 1.3 企业保留容量底线与 `upstream_isolation_verified` 门禁

> **R2 不可逾越红线**：复用同一运营 `enterprise_id` 与账本绝不等于允许个人挤占企业生产资源；仅在智算本地建一个单独 `principal_key` 或只做本地令牌桶限流，**绝对不等于上游隔离证明**。

1. **资源共享边界表（`space_provider_isolation_policy`）**：
   每条允许被 `PERSONAL` 路由使用的 `provider_resource` 必须登记并校验以下结构：

| 字段 | 含义与硬门禁要求 |
| --- | --- |
| `provider_resource_id` | 关联智算 `provider_resource.id` |
| `brand_id` | `'deepseek' \| 'zhipu'` |
| `isolation_tier` | `'DEDICATED_UPSTREAM_ACCOUNT'`（独立上游主账号/独立计费单元） \| `'SHARED_UPSTREAM_POOL'`（与企业共享同一上游余额/套餐/限流窗口） |
| `shared_boundary_evidence` | 明确记录上游按 **API Key / 项目 / 主账号 / Coding Plan 套餐窗口 / RPM-TPM 限流池** 的实际共享范围说明 |
| `enterprise_reserved_balance_floor` | 共享余额池下为企业硬保留的最小上游余额底线（个人不可消耗至此底线以下） |
| `enterprise_reserved_plan_quota` | 共享 Coding Plan 下为企业硬保留的周期/窗口配额份额 |
| `enterprise_reserved_concurrency` | 共享限流池下为企业硬保留的并发槽位（`personal_cap <= upstream_total_cap - enterprise_reserved_concurrency`） |
| `enterprise_reserved_rpm` | 共享限流池下为企业硬保留的 RPM/TPM 容量 |
| `upstream_isolation_verified` | `boolean`（**未核验上游共享层隔离证据前必须为 `false`**） |
| `public_open` | `boolean`（仅当 `upstream_isolation_verified === true` 时允许设为 `true`） |

2. **强制准入门禁**：
   - 若某渠道 `upstream_isolation_verified !== true`，禁止将该渠道用于公开个人流量（`public_open=true` 启动/配置校验直接拒绝）。
   - 对 `SHARED_UPSTREAM_POOL` 资源：每次个人 `attempt` 准入前同时核验共享层剩余可用预算 `>` `enterprise_reserved_balance_floor`（及 `enterprise_reserved_plan_quota`）与共享并发/RPM 未触及企业保留线；个人满载时企业永远 100% 优先占用其保留份额。
3. **C5 满载验收目标**：
   - 在 `PERSONAL` 并发、RPM 达到 100% 满载且存在多笔在途 `UNKNOWN` 保守风险占用的同时，企业 `EMPLOYEE`/`PROJECT` 发出合同内请求，验证：**企业请求成功率 100%、未触及个人限流拒绝、保留余额/套餐配额/并发不被个人跨池借用**（需提供本地调度 + 上游共享层约束的实测证明）。

---

## 2. D8 UNKNOWN 有界核销、权威账式、熔断与重试（任务 8.5）

### 2.1 双状态分离（`C-RESOLUTION` / `C-SETTLE`）

所有个人 `principal_quota_usage`（或等价个人 attempt 账务行）强制拆分为两条独立状态，禁止混用：

1. **`usage_evidence_status`（事实证据状态）**：
   - `pending`：刚发出或刚断流，正处于有限自动调查窗口内。
   - `confirmed_actual`：已取得可关联的真实上游 `usage`（含明确 `0` 消耗）。
   - `proven_not_dispatched`：发出前复核拦截或确认未触达上游。
   - `unverifiable_unknown`：自动调查截止后仍无法取得精确逐请求 `usage` 事实（**即使财务核销结案，本字段仍永久保留 `'unverifiable_unknown'`，直到晚到真实证据到达**）。
2. **`reservation_disposition`（占用与财务处置状态）**：
   - `held`：仍保留用户预占与总盘风险占用。
   - `settled_actual`：已按确认的真实消耗结算并释放多余预占。
   - `released_unreached`：已按未触达证明全额释放占用（`0` 扣减）。
   - `written_off_operator_absorbed`：**（C0 默认采纳兜底）** 按运营承担政策释放用户占用，用户估算扣额 = `0`，保守成本继续计入运营总盘风险。
   - `written_off_estimated`：**（策略门控分支，默认关闭）** 按预占估算扣减用户额度，严格标注“估算核销”，绝不标记为实际消耗。

### 2.2 有限调查、最终期限与逾期自动兜底

> **严禁无限期挂起**：因合同 01 已确认 DeepSeek 与智谱均 `lookup_capability: "UNSUPPORTED"`，绝不允许无限轮询或仅“转人工待办”作为终态。

| 阶段 | 锁定参数 / 期限 | 责任方 / 执行者 | 允许动作与状态流转 |
| --- | --- | --- | --- |
| **1. 断流落账** | `T0`（实时） | 智算 Gateway | 流中断 / 损坏帧 / 超时 / 崩溃恢复落库：`usage_evidence_status = 'pending'`、`reservation_disposition = 'held'` |
| **2. 自动调查窗口** | `AUTO_INVESTIGATION_DEADLINE_MS = 300_000`（5 分钟）<br>`MAX_AUTO_INVESTIGATION_ATTEMPTS = 3` | 智算后台对账 Worker | 仅检索进程遗留缓冲、本地响应日志残片或渠道存在时的有限查询；若渠道 `lookup_capability === "UNSUPPORTED"` 且无本地残片，最迟在 `T0 + 5 分钟` 自动转为 `usage_evidence_status = 'unverifiable_unknown'`（`reservation_disposition` 仍为 `held`，或依据实时兜底策略转入复核期），**立即停止轮询** |
| **3. 人工/运营最终核销期限** | `MANUAL_RESOLUTION_DEADLINE_HOURS = 72`（`T0 + 72 小时`） | 智算值班运营 / 财务管理员 | 期限内允许人工依据确凿供应商证据（如补传日志/明确退费凭证）执行：`settled_actual`、`released_unreached`、`written_off_operator_absorbed` 或（仅在策略开启时）`written_off_estimated`，全部写 `operation_log` 审计 |
| **4. 逾期自动兜底** | 超过 `T0 + 72 小时`（由每小时对账巡检定时任务执行） | 智算定时核销任务（`system:unknown-expiry-job`） | 强制终结所有超时未决 `held` 记录，按配置策略执行默认兜底（**C0 默认采纳：`written_off_operator_absorbed`**），保证 **100% 有界终态** |

- **双核销分支策略说明**：
  - **C0 默认采纳：`written_off_operator_absorbed`**（`ESTIMATED_WRITEOFF_ENABLED = false`）：保持用户“实际输入 + 输出”计量承诺，释放用户占用（`estimated_writeoff_deducted = 0`），**同时将原预占对应的保守资源成本上界永久保留在 `PERSONAL` 运营总盘风险中**；反复断流异常仍受下述 `C-BREAKER` 与 `C-POOL` 约束，不能借核销套取无限免费调用。
  - **受策略门控分支：`written_off_estimated`**（仅当显式配置 `ESTIMATED_WRITEOFF_ENABLED = true` 变更计量政策时可用）：将原预占 `reserve_estimate`（或约定估算函数）计入 `estimated_writeoff_deducted`、释放 `active_reserved`，UI 与接口必须明确显示“估算核销”，绝不混入 `confirmed_actual_tokens`。

### 2.3 晚到实际证据冲正规则（`C-RESOLUTION` / `C-LEDGER`）

当已结案（或已超时核销）的 `attempt` 随后收到可关联的真实 `usage`（例如原预占 `700`，后实际证据为 `500` 或超额 `900`）：
1. **幂等键防重**：每条晚到冲正按 `(attempt_id, evidence_source, evidence_digest)` 幂等去重，重复证据直接忽略，**绝不重复调整**。
2. **归属原期**：所有冲正记录（调整行 `space_entitlement_adjustment`）严格写入**原 `attempt` 所属 `period_month`**，**绝不跨月转移、绝不生成或增发新月额度**。
3. **两分支精确算式**：
   - 若原处置为 **`written_off_operator_absorbed`**：
     - 真实值 `actual` 写入 `confirmed_actual_tokens` 与 `actual_deducted`（如实保留事实与超额事实），**同时自动生成一笔等额的运营豁免冲正 `adjustments += actual`**，确保 `net_deducted` 对已豁免给用户的额度 **保持不反向追扣**；运营总盘将原保守风险替换为真实资源成本。
   - 若原处置为 **`written_off_estimated`**：
     - 按真实 `actual` 写入 `confirmed_actual_tokens` 与 `actual_deducted`，**同时用 `adjustments` 全额冲回此前已扣的 `estimated_writeoff_deducted`**（等价于：用户净扣从 `700` 变为 `500` 或 `900`，**绝不发生 `700 + 500` 双扣**）；若 `900` 超过授予额，如实形成 `actual_overage` 与 `budget_overcommit`。
   - 对用户“释放占用/冲正”均**不抹除**运营总盘的真实资源成本支出。

### 2.4 三端权威账式（`C-LEDGER`）

智算是唯一权威账本，网页与 App 仅按以下统一口径投影（单位均为整数 `bigint` `RAW_TOKEN`）：

- `granted`：当月授予额（固定 `100,000,000` 或 `0` 未领）
- `confirmed_actual`：所有 `usage_evidence_status = 'confirmed_actual'` 记录的真实 `input + output` 之和
- `actual_deducted`：实际消耗计入额（正常等于 `confirmed_actual`）
- `estimated_writeoff_deducted`：采用 `written_off_estimated` 核销的估算扣额之和（**未批准估算模式时恒为 `0`**）
- `adjustments`：合法冲正/豁免调整总额（每笔调整须关联 `original_attempt_id`、`reason`、`evidence_ref`、`actor_or_rule_version`）
- `active_reserved`：当前所有 `reservation_disposition = 'held'`（含在途 `RESERVED` 与待结案 `UNKNOWN`）的预占之和

**核心公式（三端唯一对齐）**：
1. `net_deducted = actual_deducted + estimated_writeoff_deducted - adjustments`
2. `net_balance = granted - net_deducted - active_reserved`
3. `available = max(0, net_balance)`
4. `actual_overage = max(0, confirmed_actual - granted)`
5. `budget_overcommit = max(0, net_deducted + active_reserved - granted)`

> **严格约束**：`actual_overage` 与 `budget_overcommit` **分列报告、绝不加总**；`available` 下限为 `0` 但不得篡改历史消费事实；过期月份的历史余额绝不在新月显示为“当前可用”。

### 2.5 分层熔断与有权解除（`C-BREAKER`）

| 熔断级别 | 触发条件 | 隔离作用域 | 跨月 / 重启 / 恢复主体行为 | 解除条件 |
| --- | --- | --- | --- | --- |
| **L1：普通月度耗尽** | `available <= 0`（或不足最低输入+输出预算） | 仅 `(principal_id, brand_id, period_month)` | 仅限原月；进入新月主动领取后自然适用新月账期 | 无需人工解除（原月不再放行） |
| **L2：单账号品牌账务异常** | 预算守恒破坏（如 `reserved < 0`）、连续多次异常断流/计量冲突、无法解释的净额异常 | **仅 `(principal_id, brand_id)`**（不波及其他品牌、其他账号或企业） | **跨月保留、进程重启保留、换设备/重登保留、管理员 `PATCH status=ACTIVE` 恢复主体时依然保留** | 必须完成对账与 `UNKNOWN` 处置 + 通过预算守恒校验 + 由有权管理员调用 `POST /principals/:id/space-breakers/:breakerId/resolve` 留审计原因 |
| **L3：个人渠道 / 品牌共性故障** | **必须有共性证据**（例如同一渠道连续 `>= N` 个不同账号出现计量结构损坏、系统性 `usage` 缺失或上游隔离失效告警） | 仅 `PERSONAL` 下的该 `brand_id` 或 `provider_resource_id` | 跨重启保留，**绝不因单条异常自动触发、绝不影响企业流量** | 故障修复确认 + 小范围受控验证通过 + 有权管理员解除并留审计 |
| **L4：个人总盘熔断** | `C-POOL` 日/月成本上限触发、或总盘配置/存储不可确认 | 全部 `PERSONAL` 新 `attempt` | 保留个人余额（返 `503`），不触发企业停服 | 预算窗口补充/恢复或存储修复并验证守恒后解除 |

### 2.6 入站幂等与 Attempt 分离（`C-REPLAY`, `C-ATTEMPT`, `C-DISPATCH`）

1. **入站请求幂等层（`gateway_request` / `space_idempotency`）**：
   - 命名空间：**`(principal_id, idempotency_key)`**（强绑定 `Idempotency-Key` Header，若缺省由客户端必传或协议网关要求个人通道强制携带；长度 `16..128`，正则 `^[A-Za-z0-9._:-]{16,128}$`）。
   - 绑定请求规范化摘要 `request_hash = SHA-256(canonicalJson({ model, messages, tools, max_tokens, ... }))`。
   - **保留窗口**：**`GATEWAY_IDEMPOTENCY_TTL_SECONDS = 86_400`（24 小时）**（有界 TTL，禁止无限期保留或无提示失效）。
   - **四分支精确行为**：
     - 同键 + 异载荷（`request_hash` 不一致）→ 拒绝 **`409 IDEMPOTENCY_CONFLICT`**；
     - 同键 + 已过 24 小时有效期 → 拒绝 **`409 IDEMPOTENCY_KEY_EXPIRED`**（**严禁静默当作新请求重发上游！**App/daemon 必须感知后决定是否提示用户或生成新键）；
     - 同键 + 同载荷 + 原请求仍在执行中 → 返回 **`409 IDEMPOTENCY_IN_PROGRESS`**（附短 `retry_after`）或附接只读查询状态；
     - 同键 + 同载荷 + 原请求已终态（成功缓存、`UNKNOWN` 待对账或明确失败）→ **直接返回已存状态/允许的安全缓存响应，零新上游调用、零新扣费**。
2. **上游 Attempt 预算分离（`C-ATTEMPT`）**：
   - 客户端/App/daemon 在明确需要重新触达上游时（例如前次失败且允许新试），**必须生成全新 `idempotency_key`**。
   - 每次可能触达上游的新 `attempt` 拥有独立持久化的预占行（`(request_id, attempt_no)`），**先消费与 `UNKNOWN` 占用继续计入可用余额扣除**（示例：剩余 `1000`，A 预占 `700` 转 `UNKNOWN` 后，B 需 `700` 必须拒绝；总额 `1000`、A 已用 `600` 后，B 需 `700` 必须拒绝，绝不能借用 A 原预占 `700`）。
3. **发出前复核（`C-DISPATCH`）**：
   - 在任何新 `attempt` 完成预占后、真正建立上游 HTTP 请求发出字节前的最后检查点，必须原子复核：
     1. `SPACE_CONSUMPTION_ENABLED === true`；
     2. 身份缓存未过期（`<= 15_000ms`）或实时确认 `active` 且无新 `invalidated_after` 与 D10 强制条款阻断；
     3. `principal.status === 'ACTIVE'` 且 `archived_at IS NULL`；
     4. 无生效的 L2/L3/L4 熔断；
     5. 当前 `Asia/Shanghai` 自然月仍等于预占所属 `period_month`（防止月末 `23:59:59` 排队跨月后用旧月额度发到新月！）。
   - 若复核任一项不通过且可证明请求尚未发出上游，**立即终止并记为 `proven_not_dispatched`（`released_unreached`），用户扣 `0`、全额释放预占**。

---

## 3. 跨三仓共享 DTO、状态枚举与错误码清单（C1–C4 直接实施基准）

### 3.1 共享枚举（`packages/contracts` ↔ `qianliu-space-account` ↔ App/Web）

```ts
export type SpaceBrandId = "deepseek" | "zhipu";

export type SpacePrincipalType = "EMPLOYEE" | "PROJECT" | "PERSONAL";

export type SpaceServiceStatus =
  | "open"
  | "not_open"
  | "rollout_excluded"
  | "cap_reached"
  | "pool_paused"
  | "disabled";

export type SpaceAccountSyncStatus = "ready" | "pending";

export type SpaceBrandEntitlementStatus =
  | "sync_pending"
  | "claimable"
  | "active"
  | "exhausted"
  | "expired"
  | "breaker_blocked"
  | "pool_paused"
  | "principal_disabled";

export type UsageEvidenceStatus =
  | "pending"
  | "confirmed_actual"
  | "proven_not_dispatched"
  | "unverifiable_unknown";

export type ReservationDisposition =
  | "held"
  | "settled_actual"
  | "released_unreached"
  | "written_off_operator_absorbed"
  | "written_off_estimated";

export type PeriodQuality = "COMPLETE" | "UNKNOWN" | "PARTIAL_WRITTEN_OFF";

export type SpaceBreakerScope =
  | "ACCOUNT_BRAND_MONTHLY_EXHAUSTED"
  | "ACCOUNT_BRAND_LEDGER_ANOMALY"
  | "CHANNEL_OR_BRAND_POOL_BREAKER"
  | "PERSONAL_GLOBAL_POOL_BREAKER";
```

### 3.2 权威品牌账期快照 DTO（`SpaceBrandEntitlementSnapshotDTO`）

```ts
export interface SpaceBrandEntitlementSnapshotDTO {
  brand_id: SpaceBrandId;
  period_month: string; // "YYYY-MM" (Asia/Shanghai)
  period_start: string; // ISO-8601
  period_end: string;   // ISO-8601
  timezone: "Asia/Shanghai";
  quota_basis: "RAW_TOKEN";
  status: SpaceBrandEntitlementStatus;
  claimed_at: string | null;
  policy_version: string | null;
  /** 全部以非负整数字符串序列化（防止 JS number > 2^53-1 精度丢失） */
  granted_tokens: string;
  confirmed_actual_tokens: string;
  actual_deducted_tokens: string;
  estimated_writeoff_deducted_tokens: string;
  adjustments_tokens: string;
  active_reserved_tokens: string;
  net_deducted_tokens: string;
  net_balance_tokens: string;
  available_tokens: string;
  actual_overage_tokens: string;
  budget_overcommit_tokens: string;
  period_quality: PeriodQuality;
  active_breaker_id: string | null;
  active_breaker_scope: SpaceBreakerScope | null;
  allowed_models: string[]; // e.g. ["qianliu-deepseek"] or ["ql-glm-5.2", "qianliu-zhipu"]
  snapshot_watermark_at: string; // ISO-8601
}
```

### 3.3 跨三仓统一错误码清单（补充 A0/B0 后完整对齐）

> 统一 JSON 错误包格式沿用 A0/B0：`{ "error": { "code", "message", "retry_after", "details" }, "request_id" }`；Gateway 北向 OpenAI 兼容端点同时保留 `error.type` 与 `x-request-id` 响应头。

| HTTP | `error.code` | 归属阶段 / 端点 | 触发条件与客户端应做动作 |
| --- | --- | --- | --- |
| `400` | `CONTEXT_LENGTH_EXCEEDED` | Gateway `/space/v1/*` | 可靠输入上界超过模型上下文窗口 |
| `400` | `IDEMPOTENCY_KEY_MISSING` / `INVALID_REQUEST` | 领取 / Gateway | 缺少或格式非法的 `Idempotency-Key` 或非法请求体 |
| `401` | `ACCESS_TOKEN_INVALID` / `ACCESS_TOKEN_EXPIRED` / `ACCESS_TOKEN_REVOKED` / `DEVICE_SESSION_REVOKED` / `INVALID_AUDIENCE` | Space / Gateway | Bearer 无效、过期、设备已撤销（`<= 15s` 内生效）或令牌 `audience` 不匹配 `"qianliu-zhisuan-personal"`；App 清设备会话引导重新登录 |
| `403` | `INSUFFICIENT_SCOPE` | Space / Gateway | 令牌缺少必需权限范围（须包含 `profile` 与 `space:app`） |
| `403` | `ACCOUNT_DISABLED` | Space / Gateway | Space 账号停用；`ensure` 不复活，拒绝领取与新调用 |
| `403` | `PRINCIPAL_DISABLED` | Space / Gateway | 智算 `PERSONAL` 主体已停用或已归档 |
| `403` | `TERMS_CONSENT_REQUIRED` | Space / Gateway (D10 强制模式) | 强制条款生效且未同意；引导同一浏览器确认条款或退出 |
| `403` | `ENTITLEMENT_NOT_OPEN` | Space `/monthly-claim` | `SPACE_ENTITLEMENT_OPEN=false` 或政策未就绪 |
| `403` | `ENTITLEMENT_NOT_IN_ROLLOUT` | Space `/monthly-claim` | `allowlist` 灰度模式下账号不在名单内 |
| `409` | `ENTITLEMENT_ALREADY_CLAIMED` | Space `/monthly-claim` | 当月已领取过两品牌权益，使用**新幂等键**再次请求（同键同载荷则幂等 `200 OK` 返回原快照）；不增发、不占用新名额 |
| `409` | `IDEMPOTENCY_CONFLICT` | Space / Gateway | 同一 `idempotency_key` 提交了不同请求载荷 |
| `409` | `IDEMPOTENCY_IN_PROGRESS` | Space / Gateway | 同键同载荷正在执行中，按 `retry_after` 查询恢复 |
| `409` | `IDEMPOTENCY_KEY_EXPIRED` | Space / Gateway | 超过 24 小时幂等保留期，禁止静默重发上游，需用户/上层生成新键再试 |
| `409` | `ENTITLEMENT_OPEN_CAP_REACHED` | Space `/monthly-claim` | 当月发放账号名额上限已满（区分于个人耗尽） |
| `409` | `ENTITLEMENT_PERIOD_MISMATCH` | Space `/monthly-claim` | 页面停留在旧月 `expected_period_month` 且请求尚未受理 |
| `409` | `PRINCIPAL_SYNC_PENDING` | Space `/monthly-claim` | `PERSONAL` 主体尚未完成同步准备 |
| `422` | `UNSUPPORTED_INPUT_TYPE` / `CAPABILITY_UNSUPPORTED` | Gateway `/space/v1/*` | 个人模型不支持的输入类型（如未授权多模态块/托管工具） |
| `429` | `QUOTA_EXHAUSTED` | Gateway `/space/v1/*` | 个人该品牌当月剩余可用 `available_tokens` 不足以覆盖本次输入上界 + 合法输出预算 |
| `429` | `PERSONAL_RATE_LIMITED` | Gateway `/space/v1/*` | 触及个人独立并发或 RPM 限流（不误报个人耗尽） |
| `503` | `AUTH_STATUS_UNVERIFIABLE` | Gateway / 智算内部 | 15s 身份缓存过期且无法联系 Space `/internal/v1/oauth/introspect`（Fail-Closed） |
| `503` | `PERSONAL_SERVICE_TEMPORARILY_UNAVAILABLE` | Space / Gateway | `PERSONAL` 总盘日/月成本预算耗尽、L3/L4 熔断或总盘存储不可用（保留个人余额） |
| `503` | `PERSONAL_SERVICE_DISABLED` | Space / Gateway | `SPACE_CONSUMPTION_ENABLED=false` 紧急关闭或兼容回退（在途继续结算） |
| `503` | `ACCOUNT_BRAND_LEDGER_BREAKER_OPEN` | Gateway `/space/v1/*` | 存在未解除的 L2 单账号品牌账务异常熔断（跨月保留直至有权解除） |
| `503` | `PERSISTENCE_UNAVAILABLE` | Space / 智算 | 数据库写锁/存储不可用，事务整体回滚 |
