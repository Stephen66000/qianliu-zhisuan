import { describe, expect, it } from "vitest";
import {
  SpaceDomainError,
  SpaceLedgerInvariantError,
  computeSpaceBrandLedgerMetrics,
  computeStrictInputTokenUpperBound,
  normalizeSpaceUsage,
  planStrictSpaceTokenBudget,
  resolveSpaceMonth,
} from "../../index.js";

describe("Space C0 Domain Rules (C-RAW / C-BOUND / C-LEDGER / C-MONTH)", () => {
  it("C-RAW: 缓存与推理 token 已包含在 input/output 内，严禁双算", () => {
    const normalized = normalizeSpaceUsage({
      input: 1200,
      output: 400,
      cache: 900,
      reasoning: 250,
    });
    expect(normalized.inputTokens).toBe(1200n);
    expect(normalized.outputTokens).toBe(400n);
    expect(normalized.cacheTokens).toBe(900n);
    expect(normalized.reasoningTokens).toBe(250n);
    expect(normalized.rawTokens).toBe(1600n);
  });

  it("C-RAW: 非法负数或非安全整数 usage 拒绝", () => {
    expect(() => normalizeSpaceUsage({ input: -1, output: 10 })).toThrow(SpaceDomainError);
    expect(() => normalizeSpaceUsage({ input: 10, output: 1.5 })).toThrow(SpaceDomainError);
  });

  it("C-BOUND: 保守输入上界覆盖中文高密度文本/Emoji/工具定义，禁止 chars/4+256 软估算低估", () => {
    const chineseText = "你好世界！".repeat(200);
    const upper = computeStrictInputTokenUpperBound({
      messages: [
        { role: "system", content: "你是严谨的工程助手" },
        { role: "user", content: chineseText },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "tc_1", type: "function", function: { name: "read", arguments: "{\"path\":\"a.ts\"}" } }],
        },
        { role: "tool", tool_call_id: "tc_1", content: "ok 🚀🔥" },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            description: "读取文件内容",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ],
      reasoning_effort: "high",
    });
    // 中文 1000 字若按 chars/4 仅 ~250；保守 UTF-8 上界必须 >= 实际字节长度并明显高于 chars/4
    expect(upper).toBeGreaterThan(BigInt(Buffer.byteLength(chineseText, "utf8")));
  });

  it("C-BOUND: 拒绝非文本多模态及托管工具 (422 UNSUPPORTED_INPUT_TYPE)", () => {
    expect(() =>
      computeStrictInputTokenUpperBound({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "看看图" },
              { type: "image_url", image_url: { url: "https://example.com/a.png" } },
            ],
          },
        ],
      }),
    ).toThrowError(expect.objectContaining({ httpStatus: 422, code: "UNSUPPORTED_INPUT_TYPE" }));

    expect(() =>
      computeStrictInputTokenUpperBound({
        messages: [{ role: "user", content: "搜索一下" }],
        tools: [{ type: "web_search" }],
      }),
    ).toThrowError(expect.objectContaining({ httpStatus: 422, code: "UNSUPPORTED_INPUT_TYPE" }));
  });

  it("C-BOUND: 超上下文窗口 400、显式 max_tokens 超余额拒绝 429、未指定时合法裁剪", () => {
    const huge = "字".repeat(25_000); // > 75k bytes > 65536 context window
    expect(() =>
      planStrictSpaceTokenBudget(
        { model: "qianliu-deepseek", brandId: "deepseek", messages: [{ role: "user", content: huge }] },
        100_000_000n,
        "2026-12",
      ),
    ).toThrowError(expect.objectContaining({ httpStatus: 400, code: "CONTEXT_LENGTH_EXCEEDED" }));

    // 可用 200 tokens, inputUpperBound ~ 40, 显式 max_tokens=500 -> 必须直接拒绝 429（不能偷偷截断）
    expect(() =>
      planStrictSpaceTokenBudget(
        {
          model: "qianliu-deepseek",
          brandId: "deepseek",
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 500,
        },
        200n,
        "2026-12",
      ),
    ).toThrowError(expect.objectContaining({ httpStatus: 429, code: "QUOTA_EXHAUSTED" }));

    // 未显式传 max_tokens 时，按剩余预算合法下调
    const plan = planStrictSpaceTokenBudget(
      {
        model: "qianliu-deepseek",
        brandId: "deepseek",
        messages: [{ role: "user", content: "hi" }],
      },
      200n,
      "2026-12",
    );
    expect(plan.attemptReserveTokens).toBe(200n);
    expect(plan.effectiveMaxTokens).toBe(200n - plan.inputUpperBound);
  });

  it("C-LEDGER: 权威账式、双超限指标分列不加总及守恒异常校验", () => {
    const m1 = computeSpaceBrandLedgerMetrics({
      grantedTokens: 1000n,
      confirmedActualTokens: 1150n,
      actualDeductedTokens: 1150n,
      estimatedWriteoffDeductedTokens: 0n,
      adjustmentsTokens: 50n,
      activeReservedTokens: 100n,
      estimatedWriteoffEnabled: false,
    });
    expect(m1.netDeductedTokens).toBe(1100n);
    expect(m1.netBalanceTokens).toBe(-200n);
    expect(m1.availableTokens).toBe(0n);
    expect(m1.actualOverageTokens).toBe(150n);
    expect(m1.budgetOvercommitTokens).toBe(200n);

    expect(() =>
      computeSpaceBrandLedgerMetrics({
        grantedTokens: 1000n,
        confirmedActualTokens: 0n,
        actualDeductedTokens: 0n,
        estimatedWriteoffDeductedTokens: 10n,
        adjustmentsTokens: 0n,
        activeReservedTokens: 0n,
        estimatedWriteoffEnabled: false,
      }),
    ).toThrow(SpaceLedgerInvariantError);

    expect(() =>
      computeSpaceBrandLedgerMetrics({
        grantedTokens: 1000n,
        confirmedActualTokens: 0n,
        actualDeductedTokens: 0n,
        estimatedWriteoffDeductedTokens: 0n,
        adjustmentsTokens: 0n,
        activeReservedTokens: -1n,
      }),
    ).toThrow(SpaceLedgerInvariantError);
  });

  it("C-MONTH: Asia/Shanghai 自然月跨年边界精确切分", () => {
    const decEnd = new Date("2026-12-31T23:59:59.000+08:00");
    const janStart = new Date("2027-01-01T00:00:00.000+08:00");
    expect(resolveSpaceMonth(decEnd).periodMonth).toBe("2026-12");
    expect(resolveSpaceMonth(janStart).periodMonth).toBe("2027-01");
  });
});
