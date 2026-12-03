# C0 合同 01：月度权益政策与模型能力计量合同（任务 8.1 & 8.2，关闭 D3 & D4）

- **文档状态**：C0 合同基线（2026-12-02）
- **所属仓库**：`/Users/stephen/Projects/qianliu-zhisuan-source`（智算侧与跨三仓共享政策基准）
- **唯一施工基线**：`_knowledge_base/仟流Space账号与月度权益OpenSpec审核-2026年12月/` 下的 `补充审核记录-R2.md`、`openspec/changes/review-space-account-and-monthly-entitlements/design.md`（§6–§7 & D3–D4）、`tasks.md`（8.1–8.2）、`specs/space-monthly-entitlements/spec.md`、`specs/space-usage-accounting/spec.md`。
- **实仓基线核查（只读）**：
  - `packages/provider-adapters/src/adapters/deepseek-adapter.ts`
  - `packages/provider-adapters/src/adapters/zhipu-adapter.ts`
  - `packages/provider-adapters/src/openai-compatible-request.ts`
  - `packages/provider-adapters/src/openai-compatible-response.ts`
  - `packages/provider-adapters/src/provider-operating-facts.ts`
  - `packages/provider-adapters/src/known-providers.ts`
  - `packages/database/migrations/0045_zhipu_weekday_window_alias.js`、`0092_employee_monthly_quota.js`
  - `apps/gateway/src/pipeline/runtime-controls.ts`

---

## 1. D3 月度权益政策定稿（任务 8.1 / `C-POLICY`, `C-CLAIM`, `C-MONTH`, `C-BRANDS`）

### 1.1 用户已定决策 vs C0 采纳工程建议

| 维度 | 属性归属 | 锁定规则与工程约束 |
| --- | --- | --- |
| 适用主体 | 用户已定 | 仅限 Space 个人账号映射的智算 `PERSONAL` 主体（不适用企业 `EMPLOYEE` / `PROJECT`） |
| 适用品牌与月度额度 | 用户已定 | 品牌 `deepseek`：`100,000,000` `RAW_TOKEN`/账号/月；品牌 `zhipu`：`100,000,000` `RAW_TOKEN`/账号/月（两品牌分别独立记账、互不通用） |
| 计量口径 | 用户已定 | `RAW_TOKEN = normalized_input_tokens + normalized_output_tokens` |
| 发放方式 | 用户已定 | **登录后主动领取**；注册、登录、OAuth 授权与余额状态查询均**不得自动发放** |
| 自然月周期与时区 | C0 采纳工程建议 | 采用 **`Asia/Shanghai` 自然月**（`period_month` 格式 `YYYY-MM`）；`period_start = 当月 1 日 00:00:00.000+08:00`，`period_end = 次月 1 日 00:00:00.000+08:00` |
| 有效期、结转与补领 | C0 采纳工程建议 | **当月有效**；月末未用余额**不结转（`carryover: false`）**；逾期未领历史月份**不补领（`backfill_past_months: false`）** |
| 领取交互形态 | C0 采纳工程建议 | **单按钮同时原子领取两品牌**：用户点击一次“领取本月权益”，服务端在同一数据库事务中同时授予 `deepseek` 与 `zhipu` 两份权益；任一门禁或写入失败整笔回滚，**绝不产生“半份已领”假成功** |
| 活动 ID 与政策版本 | C0 工程锁定 | 固定 `campaign_id = "space_monthly_free_v1"`；`policy_version`（首版 `"2026-12-v1"`）**仅作审计字段落库**，修改政策版本不得触发同月二次发放 |

### 1.2 资格唯一键与跨月幂等规则

1. **权威资格唯一键**：
   - 在智算数据库个人权益期表（例如 `space_entitlement_period` 或扩展隔离表）中锁定唯一约束：
     `UNIQUE(issuer, account_id, campaign_id, brand_id, period_month)`
     （等价对应已绑定的单一 `principal_id`：`UNIQUE(principal_id, campaign_id, brand_id, period_month)`）。
   - 严禁从客户端接收 `grant_amount`、`period_month`、`campaign_id` 或 `principal_id` 来覆盖服务端发放金额或目标账期。
2. **跨月同幂等键重试绑定首次受理月份（`C-MONTH`）**：
   - 领取接口 `POST /api/v1/entitlements/monthly-claim` 强制要求 `idempotency_key`（格式 `^[A-Za-z0-9._:-]{16,128}$`）。
   - 幂等记录按 `(principal_id, campaign_id, idempotency_key)` 持久化并绑定首次受理时的服务端 `accepted_period_month`（`Asia/Shanghai` `YYYY-MM`）。
   - 若用户 12 月 31 日 `23:59:59+08:00` 发起领取并已受理，但在网络断连后于 1 月 1 日 `00:00:02+08:00` 以**同一 `idempotency_key` + 同一载荷**重试：服务端**返回 12 月原受理结果**，绝不顺延或自动领取 1 月权益。
   - 若页面停留在旧月展示并携带可选 `expected_period_month`（如 `"2026-12"`），当服务端当前已跨入 `"2027-01"` 且该 `idempotency_key` 尚未受理过时，服务端返回 **`409 ENTITLEMENT_PERIOD_MISMATCH`**（附当前 `current_period_month` 与新月政策摘要），提示页面刷新后由用户主动领取新月。
3. **领取交互状态表**：

| 场景 | 服务端处理与原子性 | 返回状态 / 错误码 | 对用户账本影响 |
| --- | --- | --- | --- |
| 新月已登录、未领取 | 仅返回两品牌 `status = "claimable"` 与 `100,000,000` 预览信息 | `200 OK`（`GET /api/v1/entitlements`） | 不建周期行、不生成可消费额度 |
| 用户点击“稍后” | 仅在 UI 本次会话/提示态抑制弹窗，账户页保留“领取本月权益”入口 | 前端本地抑制标记，不写服务端授予 | 零发放 |
| 单按钮并发点击（不同/相同幂等键） | DB 行锁 + 唯一键保证仅一次授予；**同键同载荷**回放原成功快照（`replayed: true`）；并发**不同新幂等键**先到者授予成功、后到者命中唯一键返 `409 ENTITLEMENT_ALREADY_CLAIMED` | `200 OK` / `201 Created`（同键回放）或 `409 ENTITLEMENT_ALREADY_CLAIMED`（并发新键） | 每品牌严格仅 1 份 `100,000,000` |
| 同幂等键不同载荷（如改 `expected_period_month`） | 校验规范化 `request_hash` 不匹配 | `409 IDEMPOTENCY_CONFLICT` | 不发放、不修改原结果 |
| 双品牌授予事务中段 DB 异常 | 事务整体回滚（含开放名额预留） | `503 PERSISTENCE_UNAVAILABLE` | 零授予、无半份 |
| 换设备、换 Key、改 `policy_version` 后以**新幂等键**同月再领 | 命中既有 `(issuer, account_id, campaign_id, brand_id, period_month)` 记录 | **`409 ENTITLEMENT_ALREADY_CLAIMED`**（统一锁定；附 `details.period_month`，不消耗开放名额） | 不增发、不重置已用余额 |
| DeepSeek 耗尽、智谱尚有余额 | 仅拒绝 DeepSeek 平台模型路由 | `429 QUOTA_EXHAUSTED`（`brand_id: "deepseek"`） | 不自动扣智谱，不自动切个人 Key，不自动购买 |

---

## 2. D4 模型能力与计量表（任务 8.2 / `C-RAW`, `C-BOUND`, `C-RESOLUTION`）

### 2.1 品牌、统一模型 ID、上游路由与资源模式映射

| 品牌标识 (`brand_id`) | 智算统一模型 ID (`unified_model.alias`) | 上游模型 (`upstream_model`) | 上游资源模式 (`provider_resource.mode`) | 实仓基线端点 / 适配器 | 用户账计量单位 | 运营资源账计量单位 |
| --- | --- | --- | --- | --- | --- | --- |
| `deepseek` | `qianliu-deepseek` | `deepseek-chat` | `API` | `DeepSeekAdapter`（`https://api.deepseek.com`） | `RAW_TOKEN`（`input_tokens + output_tokens`） | 人民币现金成本（按实时计价规则版本，独立于用户额度） |
| `zhipu` | `ql-glm-5.2`、`qianliu-zhipu` | `glm-5.2`（或路由冻结的同族合法上游型号） | `API` 或 `CODING_PLAN` | `ZhipuAdapter`（标准 API 端点 / `https://open.bigmodel.cn/api/coding/paas/v4`） | `RAW_TOKEN`（`input_tokens + output_tokens`） | 当路由命中 `CODING_PLAN` 时扣 `PLAN_QUOTA` 并记套餐成本；命中 `API` 时记现金成本，均独立记账 |

> **关键约束**：
> - `ql-glm-5.2` 与 `qianliu-zhipu` 共同映射至 `brand_id = "zhipu"`，**共享同一份 `100,000,000` RAW_TOKEN 月度权益**，互不独立重复领取，亦不跨品牌扣减 `deepseek`。
> - 无论上游 `provider_resource.mode` 为 `API` 还是 `CODING_PLAN`（含时段高峰倍乘系数），**用户个人账恒定只按规范化 `input_tokens + output_tokens`（1:1 RAW_TOKEN）扣减**；上游套餐折算系数与现金消耗仅进入智算运营资源账与 `PERSONAL` 运营总盘（见合同 03）。
> - 客户端选择个人平台模型时，只能调用经服务端授权且已映射至 `deepseek` / `zhipu` 品牌的个人模型别名；用户手工配置的独立个人 Key（`personal_key`）与企业路径完全分离，品牌额度不足时**绝不自动切个人 Key 代付**。

### 2.2 Token 规范化与不双算规则（`C-RAW`）

实仓已核证据：`packages/provider-adapters/src/openai-compatible-response.ts:292-319` 与 `deepseek-adapter.ts:72-84`、`zhipu-adapter.ts:70-81`。

1. **规范化公式**：
   - `normalized_input_tokens = usage.prompt_tokens`（必须为非负安全整数）。
   - `normalized_output_tokens = usage.completion_tokens`（必须为非负安全整数）。
   - `user_raw_tokens = normalized_input_tokens + normalized_output_tokens`。
2. **缓存与推理明细不双算**：
   - **DeepSeek（`prompt_cache`）**：实仓 `DeepSeekAdapter.parseUsage` 已明确 `input: raw.prompt_tokens` 为“总输入（含缓存命中）”，`cache: raw.prompt_tokens_details?.cached_tokens ?? 0`（或 `prompt_cache_hit_tokens`）。用户账**严禁**计算 `prompt_tokens + cached_tokens`；仅扣 `normalized_input_tokens + normalized_output_tokens`，`cache_tokens` 作为运营成本计算与审计明细单独落库。
   - **推理明细（`reasoning_tokens`）**：`openai-compatible-response.ts:308-316` 从 `completion_tokens_details.reasoning_tokens` / `raw.reasoning_tokens` 解析 `reasoning`。在 OpenAI 兼容规范下 `completion_tokens` 已包含 `reasoning_tokens`；用户账**严禁**计算 `completion_tokens + reasoning_tokens`。若后续实测某特定模型/端点将思考 token 单列于 `completion_tokens` 之外（需由实测夹具明文登记），必须由对应 `Adapter.parseUsage` 在归一化层合并进 `output` 并标记 `reasoning_included_in_output: true`，结算层永远只按 `input + output` 扣量。

### 2.3 输入计数上界、工具/推理与可执行输出预算（`C-BOUND`）

> **明确禁令**：实仓 `apps/gateway/src/pipeline/runtime-controls.ts:268-281` 的 `estimateRawTokens`（`Math.ceil(inputChars / 4) + 256`）仅作企业软估算参考，**明令禁止将其作为个人严格额度路径的准入依据或证明完成条件**（中文 UTF-8 字符及特殊符号常见密度可达 `0.6 ~ 2.0 tokens/char`，且工具 schema/推理字段与固定 `+256` 均会严重低估真实消耗）。

1. **可靠输入计数 / 经验证保守上界**：
   - 个人入口（`/space/v1/chat/completions`）必须接入与目标模型族匹配的确定性输入 token 计数或经实测校准的保守上界器（`computeStrictInputTokenUpperBound`），完整覆盖：
     - `messages[]` 全部文本内容、角色包装开销（per-message framing overhead）与 `name`；
     - `tools[]`（函数名、描述、JSON Schema 参数定义）与 `tool_choice`；
     - 多轮 `assistant.tool_calls` 与 `reasoning_content`（若回传给上游）；
     - 规范化后由适配器注入的字段（如 `backfillToolReasoning`）。
   - **单字符保守兜底上界（无本地精确 BPE 分词器时允许的唯一合法上界方式）**：对每段文本按服务端已验证的多字节/符号保守上界（如每个 Unicode 标量值按该模型词表最坏拆分率 + 消息结构固定开销 + 安全冗余系数，**必须在 C3 单测与真实夹具中验证 `upper_bound >= actual_prompt_tokens` 覆盖率**），绝不允许按“字节数或字符数 ÷ 4”低估。
   - **不支持的输入类型上游前拒绝**：
     - 对当前个人模型未启用/未验证计量上界的输入类型（例如非文本多模态块 `image_url` / `input_audio` / 附件、Responses 托管工具等无法准确预估 token 消耗的输入），必须在准入阶段直接拒绝，返回 **`422 UNSUPPORTED_INPUT_TYPE`**，**零上游调用、零扣费**。
   - **输入窗口与余额双重校验**：
     - `input_upper_bound` 超过模型允许上下文上限 → 返回 `400 CONTEXT_LENGTH_EXCEEDED`；
     - 设当前可用余额 `available_raw_tokens`、最小可执行输出预算 `MIN_REQUIRED_OUTPUT_TOKENS = 1`（若请求显式传入 `min_tokens` 则取其较大值，默认 1）。若 `available_raw_tokens < input_upper_bound + MIN_REQUIRED_OUTPUT_TOKENS`，在上游前直接拒绝（`429 QUOTA_EXHAUSTED`）。
2. **可执行 `max_tokens` 输出预算**：
   - 定义平台单次调用默认最大输出上限 `DEFAULT_SPACE_MAX_OUTPUT_TOKENS`（例如 DeepSeek `8192`、GLM-5.2 `8192`；可按模型能力表配置，但不得无界）与请求上限 `MAX_ALLOWED_OUTPUT_TOKENS`。
   - 计算本次请求的预期输出上限 `requested_output = min(request.max_tokens ?? DEFAULT_SPACE_MAX_OUTPUT_TOKENS, MAX_ALLOWED_OUTPUT_TOKENS)`。
   - 若 `available_raw_tokens - input_upper_bound < requested_output`：
     - 当用户未显式指定不可裁剪下限（或业务规则允许合法裁剪至剩余可用容量）时，服务端将 `effective_max_tokens = min(requested_output, available_raw_tokens - input_upper_bound)`；若用户显式传入的 `max_tokens` 超过剩余预算且策略设为严格拒绝（**C0 锁定：若用户显式传入 `max_tokens` 大于剩余可用输出预算，直接拒绝 `429 QUOTA_EXHAUSTED`；仅当未显式传入 `max_tokens` 时，服务端按剩余余额自动合法下调 `effective_max_tokens`**，确保不擅自截断用户显式要求且避免半截输出浪费）。
   - **强制透传给上游**：智算 `toChatCompletionsRequest`（`openai-compatible-request.ts:129`）对个人请求**必须**携带 `max_tokens: effective_max_tokens`（严禁省略 `max_tokens` 放任上游无上限生成）。
   - **本次预占额度**：`attempt_reserve_tokens = input_upper_bound + effective_max_tokens`。
   - **流式边界声明**：鉴于上游在流式输出时可能出现推理/工具参数微小边界波动，技术合同明确“不在网络字节流上承诺于第 `100,000,000` 个 Token 瞬时切断”，若实际结算出现超额，按合同 03 `C-LEDGER` 如实入账并阻止后续新调用。

### 2.4 失败 attempt 计量口径（用户账 vs 资源账）

| 失败阶段 / 证据状态 | `usage_evidence_status` | 用户 `RAW_TOKEN` 扣量 | 运营资源账 / 总盘处理 |
| --- | --- | --- | --- |
| **发出前拦截 / 未触达上游**（预检拒绝、C 关闭、跨月、撤销生效、传输连接建立失败确认未发出） | `proven_not_dispatched` | **扣 `0`**，全额释放预占 | 成本 `0`，释放总盘在途占用 |
| **上游同步拒绝且无 Token 消耗**（如 HTTP `400`/`401`/`403`/`422`/`429`/`5xx` 且无 partial output、且明确无计费 usage 或返回 `0/0`） | `confirmed_actual`（`0`） | **扣 `0`**，释放预占 | 若有厂商明确零耗凭据记 `0`；若上游因格式等非零消耗则如实记成本 |
| **失败但确认产生真实 usage**（如流中途中断前客户端取消但已收到完整 `usage` footer、或错误响应体含非零 `usage`） | `confirmed_actual` | **按确认的真实 `input + output` 扣减**（不免扣） | 按真实 `usage` 计入运营成本与总盘 |
| **已发出但无法确认结果**（流中途断连、损坏 SSE 帧、超时未收完整 usage、进程崩溃） | `pending` → 超自动调查期限转 `unverifiable_unknown` | **严禁假记为 `0`！** 保留预占进入合同 03 `C-RESOLUTION` 有界核销流程 | 按原预占对应保守成本上界计入总盘风险 |

### 2.5 渠道逐请求反查与账单能力证据表（D4 / `C-RESOLUTION`）

基于对 `/Users/stephen/Projects/qianliu-zhisuan-source/packages/provider-adapters/` 的只读代码核查（尤其是 `provider-operating-facts.ts:38-41` 实仓证据及公开 API 现状）：

| 渠道 (`provider_code`) | 模式 (`mode`) | `lookup_capability` | 逐请求 `request_id` 反查 | 异步 Webhook 回调 | 账单导出粒度 / 延迟 / 保留窗口 | 实仓与工程证据 | 对 UNKNOWN 调查的意义 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `deepseek` | `API` | **`UNSUPPORTED`** | **不支持**。DeepSeek 官方无按请求 ID 反查单次 `prompt_tokens` / `completion_tokens` 的接口；仅提供账户余额接口 `GET https://api.deepseek.com/user/balance` | **不支持** | 控制台提供日/月账单明细导出（按天/按模型汇总，非实时流式推送；保留窗口受厂商控制台策略限制） | `provider-operating-facts.ts:30,39-40` 明确注释：“当前只有 DeepSeek API 公开余额接口；费用/充值流水接口不存在” | 无法通过外部 API 按 `request_id` 查回断流 Token；日账单仅作总盘差异对账，**绝不可冒充逐请求精确 Token** |
| `zhipu` | `API` / `CODING_PLAN` | **`UNSUPPORTED`** | **不支持**。智谱开放平台无按单次请求 ID 反查精确 Token 的 API；仅依赖请求响应体或 `stream_options.include_usage` 尾帧 | **不支持** | 控制台提供日汇总账单与 Coding Plan 周期用量汇总（存在分钟至小时/跨日延迟） | `provider-operating-facts.ts:38-51` 对智谱余额/流水接口返回 `null`（`NOT_SUPPORTED`）；`zhipu-adapter.ts` 仅从兼容流/JSON 响应解析 `usage` | 断流未收到 `include_usage` 尾帧时无第三方单笔反查源；必须依合同 03 走有界调查与兜底核销 |

### 2.6 验证层级严格区分（D6 门禁）

本合同要求 C1–C5 收执严格区分以下三类证据，禁止混为一谈：
1. **工程与模拟桩验证（Mock / Stub / Isolated Integration）**：使用 `StubUpstream` 与受控测试夹具，证明唯一键、双算拦截、输入上界、`max_tokens` 下发、流式断流 `UNKNOWN`、幂等结算与超额公式在工程逻辑上 `PASS`。
2. **模型能力与限额真实渠道验证（待 D6 生产凭据与授权范围确认）**：在 D6 明确指定受控测试账号、预算上限后，分别对 `qianliu-deepseek`（DeepSeek API）与 `ql-glm-5.2`（智谱 API/Coding Plan）执行小额度真实公网请求，验证真实 `prompt_tokens`/`completion_tokens`/`cached_tokens`/`reasoning_tokens` 解析、可执行 `max_tokens` 生效与耗尽拦截；**单品牌通过不等于全包通过，未获真实凭据前两渠道真实限额项均显式标为“待生产凭据验证”**。
3. **真实 App / 网页闭环联验（C5）**：在真机安装包（B2 产物）与独立 Space 服务（A/B）联通下完成完整闭环。
