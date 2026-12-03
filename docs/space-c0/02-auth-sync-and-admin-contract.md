# C0 合同 02：跨链鉴权、可靠同步与管理端接口合同（任务 8.3，关闭 D5(C) & D10 一致性）

- **文档状态**：C0 合同基线（2026-12-02）
- **所属仓库**：`/Users/stephen/Projects/qianliu-zhisuan-source`（跨 Space 账号服务、Space App 与智算三仓协作基准）
- **唯一施工基线**：`_knowledge_base/仟流Space账号与月度权益OpenSpec审核-2026年12月/` 下的 `补充审核记录-R2.md`、`openspec/changes/review-space-account-and-monthly-entitlements/design.md`（§4–§5、§10 & D5/D10）、`tasks.md`（8.3）、`specs/space-personal-principal/spec.md`、`specs/space-monthly-entitlements/spec.md`。
- **上游合同对齐（只读）**：
  - `qianliu-space-account/docs/a0/02-api-and-policy-contract.md`（§5 D10 条款门禁、§6 统一错误包）
  - `qianliu-space-account/docs/b0/01-oauth-and-session-contract.md`（§1–§5 OAuth/PKCE/设备会话）
- **实仓基线核查（只读）**：
  - `packages/database/migrations/0002_principal.js`、`0025_principal_archive.js`
  - `packages/contracts/src/admin-permissions.ts`、`apps/control-api/src/admins/access.ts`
  - `apps/control-api/src/principals/routes.ts`、`apps/web/src/pages/Principals.tsx`、`apps/web/src/pages/Usage.tsx`
  - `deploy/caddy/Caddyfile`

---

## 1. 服务间认证、有界撤销与 D10 跨链一致（`C-AUTH` / `A-TERMS` / D5(C)）

### 1.1 服务间专用鉴权通道

- **严禁客户端持有**：Space App、浏览器前端及普通客户端均**严禁**持有智算管理端会话/密钥、服务间共享密钥或上游厂商 Key。
- **服务端共享密钥头**：`X-Space-Internal-Auth: <SPACE_INTERNAL_SHARED_SECRET>`（独立配置项，仅限服务端环境变量或 `*_FILE` 注入，长度 `>= 32`，与 `OTP_HMAC_SECRET` / `SESSION_SECRET` / `ADMIN_PEPPER` 隔离，禁止写入任何客户端构建变量或普通日志）。
- **网络隔离要求**：`/internal/v1/*`（Space）与 `/internal/space/*`（智算 `control-api`）仅允许内网/回环或 TLS 双向/受控私网反代访问，**绝不在公网反代暴露**。

### 1.2 Space 内部校验接口：`POST /internal/v1/oauth/introspect`

智算（Gateway 与 Space BFF 代理层之外的独立校验场景）在校验来自 App 的 `Authorization: Bearer <access_token>` 时，通过本接口向 Space 确认最新设备会话、账号状态与 D10 条款状态：

- **请求头**：`X-Space-Internal-Auth: <secret>`、`X-Request-Id: <req_id>`
- **请求体**：
```json
{
  "token": "qla_<opaque_token>",
  "token_type_hint": "access_token",
  "expected_audience": "qianliu-zhisuan-personal",
  "required_scopes": ["profile", "space:app"]
}
```
- **校验逻辑（Space 权威执行）**：
  1. 对 `token` 计算与 B0 一致的 HMAC-SHA256 摘要，查询 `access_tokens`、`device_sessions` 与 `accounts`。
  2. 核验 `expected_audience === "qianliu-zhisuan-personal"` 且令牌具备 `profile` 与 `space:app` 权限范围（`scope`）。
  3. 核验 `access_tokens.revoked_at IS NULL AND expires_at > now`。
  4. 核验 `device_sessions.status === 'active' AND revoked_at IS NULL AND absolute_expires_at > now`。
  5. 核验 `accounts.status === 'active'`（若为 `'disabled'` 返回失效原因 `ACCOUNT_DISABLED`）。
  6. 核验 D10 `A-TERMS` 条款策略：
     - 若当前生效条款模式为 `required_on_next_auth`：存量已授权设备会话**不阻断**，`active: true`，`terms_status.terms_consent_required = false`；
     - 若当前生效条款模式为 `required_from` 且 `mandatory_enforcement_supported === true` 且 `now >= effective_from` 且用户已同意版本低于当前必需版本：统一返回 **`active: false`** 与 **`inactive_reason: "TERMS_CONSENT_REQUIRED"`**，并仍附带已识别的 `account_id`、`device_session_id`、`account_status`、`device_status` 与 `terms_status`（`terms_consent_required: true` + `required_terms`），供智算直接拦截返 `403 TERMS_CONSENT_REQUIRED` 并引导回同一浏览器确认（设备会话本身保留不作废，浏览器同意后恢复可用）。
- **响应 `200 OK`（有效）**：
```json
{
  "active": true,
  "issuer": "https://space.qianliukeji.com.cn",
  "account_id": "acc_01JXYZ...",
  "device_session_id": "dev_01JXYZ...",
  "audience": "qianliu-zhisuan-personal",
  "scope": "profile space:app",
  "account_status": "active",
  "device_status": "active",
  "terms_status": {
    "enforcement_mode": "required_on_next_auth",
    "terms_consent_required": false,
    "required_terms": null
  },
  "exp": "2026-12-02T17:30:00.000Z"
}
```
- **响应 `200 OK`（失效/受限，不返回 5xx）**：
  - `active: false` 时必带确定 `inactive_reason`：`"ACCESS_TOKEN_INVALID"` | `"ACCESS_TOKEN_EXPIRED"` | `"ACCESS_TOKEN_REVOKED"` | `"DEVICE_SESSION_REVOKED"` | `"ACCOUNT_DISABLED"` | `"TERMS_CONSENT_REQUIRED"` | `"INVALID_AUDIENCE"` | `"INSUFFICIENT_SCOPE"`。
  - 当 `inactive_reason === "TERMS_CONSENT_REQUIRED"` 时，响应同时保留 `account_id`、`device_session_id`、`account_status: "active"`、`device_status: "active"` 与 `terms_status` 对象；其余失效原因下可省略或置 `null`（不缓存正结果）。

### 1.3 有界撤销传播与缓存失效（15 秒硬上限 + Fail-Closed）

1. **缓存时限锁定**：
   - 智算网关允许对同一 `(access_token_digest)` 的 `/internal/v1/oauth/introspect` 成功结果做短期内存/Redis 缓存，**缓存生存时间硬上限固定为 `MAX_REVOCATION_PROPAGATION_MS = 15_000`（15 秒）**，且同时不得超过令牌自身的 `exp` 剩余时间（取 `min(15_000, exp - now)`）。
   - **严禁**任何形式的无限期缓存、本地自包含 JWT 永久信任或绕过 `introspect` 的静默兜底。
2. **主动推送失效接口：`POST /internal/space/auth/invalidate`（智算提供）**：
   - 当 Space 发生以下任一状态变更时，必须在写事务提交后**立即异步推送**至智算 `POST /internal/space/auth/invalidate`（超时 `<= 2000ms`，失败记告警但不阻塞 Space 原操作，依靠 15s 有界 TTL 兜底收口）：
     - 单设备撤销（`device_session_id`）
     - 全部设备撤销（`account_id` + `scope: "all_devices"`）
     - 账号停用（`account_id` + `reason: "account_disabled"`）
     - 强制条款生效或触发全量重确认（`reason: "mandatory_terms_effective"` + `effective_from`）
   - 智算收到 `invalidate` 后，立即驱逐对应 `device_session_id` 或 `account_id` 的全部缓存条目，**并设置本地最小时间戳屏障（`invalidated_after`）**，防止并发回写旧缓存。
3. **缓存过期且无法联系 Space 时 Fail-Closed**：
   - 若缓存条目已超过 `MAX_REVOCATION_PROPAGATION_MS`（或已被 `invalidate` 驱逐），智算向 Space `/internal/v1/oauth/introspect` 发起校验失败（网络超时、连接拒绝、5xx 或配置缺失）：
   - **必须失败关闭**：拒绝新的权益领取、拒绝新的模型 `attempt` 发出（包括排队中准备发出前的 `C-DISPATCH` 复核），返回 **`503 AUTH_STATUS_UNVERIFIABLE`**；
   - **已发事实不受阻断**：已经实际发往上游并处于在途/流式/待结算状态的 `attempt` 仍继续完成结算与 `UNKNOWN` 恢复，绝不因身份不可确认而清零消费。

### 1.4 全链状态传播矩阵（对齐 `design.md` §5）

| 触发动作 | Space 网页会话 | 其他有效 App 设备 | 个人新领取 / 模型调用 (`C`) | 已发 `attempt` 事实 |
| --- | --- | --- | --- | --- |
| 当前网页退出 | 当前网页失效 | 保持有效 | 网页不能领取；有效设备不受影响 | 继续结算 |
| App 退出 / 单设备撤销 | 保持有效 | 其他设备保持有效 | 被撤设备在 `<= 15s`（推送命中即刻）内被拒（`401 ACCESS_TOKEN_REVOKED`） | 继续结算 |
| 全部设备撤销 | 网页保持有效 | 全部设备失效 | 所有设备被拒；网页仍可按本人权限查看/操作 | 继续结算 |
| Space 账号停用 | 网页与发码/恢复全部失效 | 全部设备失效 | 全部拒绝（`403 ACCOUNT_DISABLED`），**`ensure` 不复活** | 继续结算 |
| 仅智算 `PERSONAL` 主体停用 | A/B 身份可保留 | A/B 会话可保留 | 智算拒绝领取与消费（`403 PRINCIPAL_DISABLED`） | 继续结算 |
| D10 常规模式 (`required_on_next_auth`) | 存量继续有效（下次交互重登/新授权才要求同意） | 存量继续有效 | 存量继续有效，**不误踢** | 继续结算 |
| D10 强制模式 (`required_from` 生效且未同意) | 受限仅可查/同意/退出（`403`） | 不可刷普通权限，拒绝普通访问 | 拒绝新领取与新 `attempt`（`403 TERMS_CONSENT_REQUIRED`）；不删本地任务 | 继续结算 |

### 1.5 D10 全链一致错误样例（A → B → C 校验）

```json
// 样例 1：D10 强制模式生效且用户未同意新版条款（A /me、B /oauth/token、C /space/v1/chat/completions 一致）
// HTTP 403 Forbidden
{
  "error": {
    "code": "TERMS_CONSENT_REQUIRED",
    "message": "服务条款已更新且需立即确认，请前往网页端同意最新条款后再继续。",
    "retry_after": null,
    "details": {
      "enforcement_mode": "required_from",
      "effective_from": "2027-01-01T00:00:00.000Z",
      "required_terms": {
        "policy_id": "pol_202701_v2",
        "terms_version": "2027-01-01",
        "privacy_version": "2027-01-01"
      },
      "restricted_actions": ["accept_terms", "logout", "read_terms"]
    }
  },
  "request_id": "req_01JXYZ..."
}

// 样例 2：智算 15s 缓存过期且无法联系 Space /internal/v1/oauth/introspect（Fail-Closed）
// HTTP 503 Service Unavailable
{
  "error": {
    "code": "AUTH_STATUS_UNVERIFIABLE",
    "message": "身份状态暂不可核验，已暂停新的个人权益领取与模型调用。",
    "retry_after": 5,
    "details": {
      "max_revocation_propagation_ms": 15000
    }
  },
  "request_id": "req_01JXYZ..."
}
```

---

## 2. 可靠注册同步与个人主体隔离（`C-SYNC`, `C-IDENTITY`, `C-DISABLED`, `C-ENTERPRISE`）

### 2.1 `PERSONAL` 主体模型与唯一映射（`C-IDENTITY`）

1. **主体类型扩展**：
   - 智算 `principal.type` 枚举由 `'EMPLOYEE' | 'PROJECT'` 扩展为 **`'EMPLOYEE' | 'PROJECT' | 'PERSONAL'`**。
   - **归属企业固定**：`PERSONAL` 主体统一挂载到智算服务端配置 `SPACE_OPERATING_ENTERPRISE_ID` 对应的运营企业下，**严禁**接收客户端传入 `enterprise_id`、`principal_id` 或其他 `account_id`。
2. **唯一个人映射表（拟定 `space_principal_binding`）**：
   - 主键 / 唯一索引：
     - `UNIQUE(issuer, account_id)`（保证同一 Space 账号无论并发多少次只创建唯一 `principal_id`）
     - `UNIQUE(enterprise_id, principal_id)`（一个 `PERSONAL` 主体只对应一个 Space 账号）
   - `issuer` 固定取配置 `SPACE_PUBLIC_ORIGIN`（生产为 `"https://space.qianliukeji.com.cn"`）；**禁止**按邮箱字符串合并既有 `EMPLOYEE` 主体，**禁止**授予管理员角色、员工身份或写入组织通讯录。

### 2.2 可靠同步与存量补齐（`C-SYNC` / F8）

1. **事务内落本地 Outbox、事务外零 RPC**：
   - Space 在用户完成注册建号（`POST /api/v1/auth/agreement/accept`）的**同一个 SQLite 写事务**内，写入本地持久表 `principal_sync_outbox`（`account_id`, `issuer`, `status = 'pending'`, `attempt_count = 0`, `next_retry_at`）。
   - **禁止**在建号事务内发起对智算的同步 HTTP RPC；无论智算是否离线或 C 开关关闭，A 注册与 B 登录均正常提交成功，不回滚、不阻塞。
2. **幂等开户接口：`POST /internal/space/principals/ensure`（智算提供）**：
   - **请求体**：`{ "issuer": "https://space.qianliukeji.com.cn", "account_id": "acc_...", "display_label": "al***@example.com", "account_status": "active" | "disabled" }`（注：`display_label` 仅保存脱敏或非敏感可读标签如 `account_id` 缩写，严禁在智算普通列表泄露未脱敏隐私规则违例字段）。
   - **事务逻辑**：智算在事务内使用咨询锁（`pg_advisory_xact_lock`）+ `INSERT ... ON CONFLICT (issuer, account_id) DO NOTHING` 保证并发只建立一条 `principal`（`type = 'PERSONAL'`）与 `space_principal_binding`。
   - **`C-DISABLED` 硬约束**：若该 `(issuer, account_id)` 已存在映射主体且该主体 `status = 'DISABLED'` 或 `archived_at IS NOT NULL`，`ensure` **必须原样返回已有 `principal_id` 与真实状态（`status: "DISABLED"`, `archived: true/false`），绝不自动激活、绝不重建新主体、绝不重置或解锁月度权益资格**！
   - 若请求侧传 `account_status === "disabled"` 且主体尚未创建，新建主体状态直接设为 `DISABLED`（不自动激活）。
3. **三路兜底收口**：
   - 路径 A：Space 后台 outbox 异步投递与指数退避重试（覆盖“建号提交后进程崩溃”、“智算成功但响应回执丢失”）。
   - 路径 B：C 开启后或周期性存量扫描补齐任务（扫描 `principal_sync_outbox.status IN ('pending', 'failed')` 与未绑定 `principal_id` 的存量账号）。
   - 路径 C：用户首次访问 `GET /api/v1/entitlements` / `GET /api/v1/usage` 或领取时，若 Space 发现尚未完成同步且 C 已开启，可按需触发单次幂等 `ensure`；若仍未就绪（智算暂离线），返回 **`account_sync_status: "pending"`（准备中）**，**禁止在该状态下领取或发起模型消费**。

### 2.3 企业语义隔离（`C-ENTERPRISE`）

- 所有既有的智算查询/分配路径（`employee-model-rules`、全员授权 `applyPublishedEmployeeRules`、员工月池 `employee-quota-period-repository.ts` 中的 `principal.type === "EMPLOYEE"`、组织通讯录 `person` / `directory`、部门/项目成本分摊 `project_department_assignment` / `operating_bill` 部门归集）**必须显式限定 `principal.type = 'EMPLOYEE'` 或 `'PROJECT'`**，绝对禁止使用“非 `PROJECT` 即员工”的隐含判断。
- 个人请求产生的上游消耗仍正常进入智算资源账（`usage_event` / `operating_bill`），并可通过 `principal_type = 'PERSONAL'` 独立筛选辨识，绝不污染企业部门分摊或企业员工月池统计。

---

## 3. 三仓对外、内部与管理端接口合同（`C-ADMIN`）

### 3.1 Space 对外接口（Web Cookie 或 App Bearer Token 鉴权）

| 路由 | 鉴权与门禁 | 职责与核心响应字段 |
| --- | --- | --- |
| `GET /api/v1/entitlements` | `__Host-ql_space_session` 或 App `Bearer`；校验账号 `active` 与 D10 | 仅查询不发放。返回 `account_sync_status` (`"ready" \| "pending"`)、`service_status` (`"open" \| "not_open" \| "rollout_excluded" \| "cap_reached" \| "pool_paused" \| "disabled"`)、`period_month`、`brands: SpaceBrandEntitlementSnapshotDTO[]`（字段严格对齐合同 03 §3.2：`brand_id`, `period_month`, `period_start`, `period_end`, `timezone`, `quota_basis`, `status`, `claimed_at`, `policy_version`, `granted_tokens`, `confirmed_actual_tokens`, `actual_deducted_tokens`, `estimated_writeoff_deducted_tokens`, `adjustments_tokens`, `active_reserved_tokens`, `net_deducted_tokens`, `net_balance_tokens`, `available_tokens`, `actual_overage_tokens`, `budget_overcommit_tokens`, `period_quality`, `active_breaker_id`, `active_breaker_scope`, `allowed_models`, `snapshot_watermark_at`）、`snapshot_watermark_at`。未同步完成返回 `pending` 准备中且不报假额度 |
| `POST /api/v1/entitlements/monthly-claim` | Web 另须 `Origin` + `X-CSRF-Token`；App `Bearer` 须有效设备会话；校验 D10 | 必填 `idempotency_key`，可选 `expected_period_month`。原子触发智算为两品牌同时授予各 `100,000,000` `RAW_TOKEN`；若主体尚未同步先执行按需 `ensure`（若主体 `DISABLED` 返 `403 PRINCIPAL_DISABLED`） |
| `GET /api/v1/usage` | `__Host-ql_space_session` 或 App `Bearer`；校验 D10 | 查询参数 `period_month`（默认当月）、`brand_id`、`limit`、`offset`。返回当期权威账式快照（含 `confirmed_actual_tokens`、`actual_deducted_tokens`、`estimated_writeoff_deducted_tokens`、`adjustments_tokens`、`active_reserved_tokens`、`available_tokens`、`actual_overage_tokens`、`budget_overcommit_tokens`）与脱敏后的请求/核销明细（不含上游密钥/管理信息） |

### 3.2 智算个人模型入口（Gateway）

- **统一入口路径**：`POST /space/v1/chat/completions`（与 Caddy 反代配置新增 `/space/v1/* -> gateway:8787` 对齐；不占用企业 `/v1/chat/completions` 的 `principal_key` 鉴权管道，严禁走 `company_gateway`）。
- **准入链路（全部在触发任何上游调用前完成）**：
  1. 提取 `Authorization: Bearer <space_access_token>` → 调用本地 15s 有界缓存 / Space `POST /internal/v1/oauth/introspect`（缺/失效/撤销/停用/D10 强制条款未同意均按各自错误码拒绝，Space 不可达且缓存过期返 `503 AUTH_STATUS_UNVERIFIABLE`）。
  2. 校验 `SPACE_CONSUMPTION_ENABLED`（C 消费开关）为 `true`（关闭返回 `503 PERSONAL_SERVICE_DISABLED`）。
  3. 映射 `(issuer, account_id)` → `PERSONAL` 主体，校验 `principal.status === 'ACTIVE'` 且 `archived_at IS NULL`（否则 `403 PRINCIPAL_DISABLED`）。
  4. 校验入站幂等键 `Idempotency-Key`（见合同 03 `C-REPLAY`）。
  5. 校验模型归属（`qianliu-deepseek` → `deepseek`；`ql-glm-5.2` / `qianliu-zhipu` → `zhipu`）、分层熔断状态、个人当月品牌余额（输入上界 + 可执行 `max_tokens`）、`PERSONAL` 总盘日/月预算与独立并发/RPM、企业保留容量门禁。
  6. 仅使用明确路由的个人可用资源凭证调用上游，**绝对不回退至企业默认授权或用户 `personal_key`**。

### 3.3 智算内部接口（`control-api`，`X-Space-Internal-Auth` 鉴权）

| 路由 | 调用方 | 职责 |
| --- | --- | --- |
| `POST /internal/space/principals/ensure` | Space (`outbox` / 补齐 / 按需) | 幂等创建/返回 `PERSONAL` 主体及绑定关系；已停用/归档原样返回不复活 |
| `POST /internal/space/auth/invalidate` | Space (撤销 / 停用 / 条款) | 主动驱逐智算 Gateway 15s 身份缓存并写入 `invalidated_after` 屏障 |
| `GET /internal/space/entitlements` | Space (`GET /api/v1/entitlements`) | 返回指定 `(issuer, account_id)` 在目标 `period_month` 的两品牌权威权益快照与服务开放态 |
| `POST /internal/space/entitlements/monthly-claim` | Space (`POST /api/v1/entitlements/monthly-claim`) | 单事务检查灰度与开放名额上限，原子授予两品牌并绑定首次受理 `period_month` |
| `GET /internal/space/usage` | Space (`GET /api/v1/usage`) | 返回个人两品牌权威用量快照与明细列表 |

### 3.4 智算现有管理端扩展（`C-ADMIN`，`control-api` + `apps/web`）

1. **复用既有 RBAC 权限模型**：
   - 沿用 `packages/contracts/src/admin-permissions.ts` 中的 `principals` 与 `usage` 模块权限（`SUPER_ADMIN` 或拥有对应 `view` / `operate` 权限的 `CUSTOM` 角色），**不新建公众管理后台**。
   - 无权限管理员或公众用户访问管理路由返回 `403 permission_denied` / `401 unauthenticated`；审计日志（`operation_log`）禁止记录密钥与邮箱明文之外的秘密凭据。
2. **`/principals` 路由与「使用主体」管理页扩展**：
   - `GET /principals` 查询参数 `type` 枚举扩展为 `z.enum(["EMPLOYEE", "PROJECT", "PERSONAL"]).optional()`；前端 `TYPE_LABEL` 增加 `PERSONAL: "Space 个人"`，列表支持筛选 `PERSONAL`，展示其脱敏标识与状态（不显示部门/通讯录/企业员工规则按钮）。
   - 新增 `GET /principals/:id/space-entitlements`（受 `requireAuth` + `principals` `view` 保护）：返回指定 `PERSONAL` 主体在各月份（含当月）`deepseek` 与 `zhipu` 两品牌的授予额、已确认实际消耗、实际扣额、估算核销扣额、调整额、有效预占、可用余额、双超限指标及独立熔断状态。
   - **停用与恢复操作**：沿用 `PATCH /principals/:id`（`{ status: "DISABLED" | "ACTIVE", reason?: string }`，必须携带或生成审计记录 `operation_log`：`actor`、`target_type: "principal"`、`target_id`、`created_at`、`reason`、`result`）：
     - 停用（`DISABLED`）：立即阻止新领取与新个人调用，在途 `attempt` 与 `UNKNOWN` 继续结算；
     - 恢复（`ACTIVE`）：保留原 `principal_id`、原领取记录与原账本；**恢复动作绝对不增发额度、不复活已被 Space 撤销的 `device_sessions`、不解除 Space `accounts.status = 'disabled'`、也不自动解除独立的账务异常熔断（`C-BREAKER`）**。
   - 账务异常熔断解除接口（需 `principals` `operate` 或 `runtime` `operate` 权限 + 审计原因 + 预算守恒校验通过）：`POST /principals/:id/space-breakers/:breakerId/resolve`（详见合同 03）。
   - 用量账本页（`/usage`）支持按 `principal_type=PERSONAL`（或直接跳转 `principal_id`）筛选查看个人请求明细，企业员工/项目列表与默认规则行为保持完全不变。

---

## 4. C1–C4 跨三仓单一 Writer 分工表

> 为防止多作者并改冲突，以下划分在 Wave 2 并行实施阶段严格按文件路径独占执行；**严禁任何作者修改其他作者独占路径或未列入的公共共享文件（需改共享 DTO 时通过协调人或先冻结合同）**。

| 角色 ID | 独占仓库与路径范围 | 负责任务（`tasks.md`） | 禁止触碰区域 |
| --- | --- | --- | --- |
| **`c-zhisuan-core`** | `/Users/stephen/Projects/qianliu-zhisuan-source/` 下的：<br>- `packages/database/**`<br>- `packages/domain/**`<br>- `packages/contracts/**`<br>- `packages/provider-adapters/**`<br>- `packages/config/**`<br>- `apps/gateway/**`<br>- `apps/control-api/**`<br>- `deploy/**` | **C1**（9.1–9.5 后端）<br>**C2**（10.1–10.4 后端）<br>**C3**（11.1–11.9 后端） | 严禁修改 `qianliu-zhisuan-source/apps/web/**`、`qianliu-space-account/**`、`仟流Agent-开发/**` |
| **`c-space-account`** | `/Users/stephen/Projects/qianliu-space-account/**`（迁移、后端服务 `src/**`、Space 网页前端 `web/**`、契约与测试） | **C1**（9.2 `outbox`/`ensure`、9.4 `introspect`/invalidate）<br>**C2**（10.1–10.2 Space BFF）<br>**C4**（12.1–12.2 网页端领取/状态/用量 UI） | 严禁修改 `qianliu-zhisuan-source/**`、`仟流Agent-开发/**` |
| **`c-app-ui`** | 1. `/Users/stephen/Projects/qianliu-zhisuan-source/apps/web/**`（智算管理后台 React 页面与 API client）<br>2. `/Users/stephen/Projects/仟流Agent-开发/**`（Space App 个人账户领取/用量/个人模型路径） | **C4**（12.1–12.2 App 端 UI 与 `/space/v1` 入口、12.3 智算管理页 `PERSONAL` 视图） | 严禁修改 `qianliu-zhisuan-source/packages/**`、`apps/gateway/**`、`apps/control-api/**`、`qianliu-space-account/**` |
| **`c-verifier`** | **严格只读**（全仓可检视，0 文件写入） | C0 / Wave 2 / C5 独立核验 | 严禁创建、编辑或删除任何文件 |
