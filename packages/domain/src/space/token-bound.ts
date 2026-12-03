import { SpaceDomainError } from "./errors.js";

const UNSUPPORTED_CONTENT_TYPES = new Set([
  "image_url",
  "input_image",
  "input_audio",
  "audio",
  "file",
  "input_file",
  "video",
  "video_url",
]);

const MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  "qianliu-deepseek": 65_536,
  "ql-glm-5.2": 131_072,
  "qianliu-zhipu": 131_072,
};

const DEFAULT_MAX_OUTPUT_TOKENS: Record<"deepseek" | "zhipu", number> = {
  deepseek: 8192,
  zhipu: 8192,
};

const MAX_ALLOWED_OUTPUT_TOKENS = 32_768;

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractTextAndValidateContent(content: unknown, path: string): number {
  if (content === null || content === undefined) return 0;
  if (typeof content === "string") {
    return utf8ByteLength(content);
  }
  if (Array.isArray(content)) {
    let bytes = 0;
    for (let i = 0; i < content.length; i += 1) {
      const part = content[i];
      if (typeof part === "string") {
        bytes += utf8ByteLength(part);
        continue;
      }
      if (!isPlainRecord(part)) {
        throw new SpaceDomainError(422, "UNSUPPORTED_INPUT_TYPE", `不支持的输入内容块: ${path}[${i}]`, {
          details: { path: `${path}[${i}]` },
        });
      }
      const type = typeof part.type === "string" ? part.type : "";
      if (UNSUPPORTED_CONTENT_TYPES.has(type) || (type !== "text" && type !== "input_text" && type !== "thinking")) {
        throw new SpaceDomainError(
          422,
          "UNSUPPORTED_INPUT_TYPE",
          `个人模型暂不支持非文本输入类型: ${type || "unknown"}`,
          { details: { content_type: type || "unknown", path: `${path}[${i}]` } },
        );
      }
      const textVal = typeof part.text === "string"
        ? part.text
        : typeof part.thinking === "string"
          ? part.thinking
          : "";
      bytes += utf8ByteLength(textVal) + 8;
    }
    return bytes;
  }
  throw new SpaceDomainError(422, "UNSUPPORTED_INPUT_TYPE", `不支持的消息内容格式: ${path}`, {
    details: { path },
  });
}

function validateAndMeasureTools(tools: unknown): number {
  if (tools === undefined || tools === null) return 0;
  if (!Array.isArray(tools)) {
    throw new SpaceDomainError(400, "INVALID_REQUEST", "tools 必须是数组");
  }
  let tokens = 0;
  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i];
    if (!isPlainRecord(tool) || tool.type !== "function" || !isPlainRecord(tool.function)) {
      const toolType = isPlainRecord(tool) && typeof tool.type === "string" ? tool.type : "unknown";
      throw new SpaceDomainError(
        422,
        "UNSUPPORTED_INPUT_TYPE",
        `个人模型不支持托管或非函数工具类型: ${toolType}`,
        { details: { tool_type: toolType, index: i } },
      );
    }
    if (typeof tool.function.name !== "string" || tool.function.name.trim() === "") {
      throw new SpaceDomainError(400, "INVALID_REQUEST", `tools[${i}].function.name 必填`);
    }
    tokens += utf8ByteLength(JSON.stringify(tool.function)) + 16;
  }
  return tokens;
}

export interface SpaceChatRequestInput {
  model: string;
  brandId: "deepseek" | "zhipu";
  messages: unknown[];
  tools?: unknown;
  tool_choice?: unknown;
  max_tokens?: unknown;
  min_tokens?: unknown;
  reasoning_effort?: unknown;
  thinking?: unknown;
}

export interface StrictTokenBudgetPlan {
  inputUpperBound: bigint;
  effectiveMaxTokens: bigint;
  attemptReserveTokens: bigint;
  contextWindow: number;
}

/**
 * C-BOUND：确定性保守输入上界 + 可执行 max_tokens 输出预算。
 * 绝不使用 chars/4 + 256 软估算；按 UTF-8 byte-level BPE 最坏拆分率 + 结构包装 + 10% 余量计算上界。
 */
export function computeStrictInputTokenUpperBound(input: {
  messages: unknown[];
  tools?: unknown;
  tool_choice?: unknown;
  reasoning_effort?: unknown;
  thinking?: unknown;
}): bigint {
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    throw new SpaceDomainError(400, "INVALID_REQUEST", "messages 必须是非空数组");
  }

  let byteTokens = 16; // 对话根包装开销
  for (let i = 0; i < input.messages.length; i += 1) {
    const msg = input.messages[i];
    if (!isPlainRecord(msg) || typeof msg.role !== "string") {
      throw new SpaceDomainError(400, "INVALID_REQUEST", `messages[${i}] 格式非法`);
    }
    if (msg.attachments !== undefined) {
      throw new SpaceDomainError(422, "UNSUPPORTED_INPUT_TYPE", "个人模型不支持附件输入", {
        details: { path: `messages[${i}].attachments` },
      });
    }
    // 角色 + 每条消息固定包装开销（含 DeepSeek/GLM 缺失 reasoning_content 回填余量）
    byteTokens += 14 + utf8ByteLength(msg.role);
    if (typeof msg.name === "string") {
      byteTokens += utf8ByteLength(msg.name) + 4;
    }
    byteTokens += extractTextAndValidateContent(msg.content, `messages[${i}].content`);
    if (typeof msg.reasoning_content === "string") {
      byteTokens += utf8ByteLength(msg.reasoning_content) + 8;
    }
    if (msg.tool_calls !== undefined) {
      if (!Array.isArray(msg.tool_calls)) {
        throw new SpaceDomainError(400, "INVALID_REQUEST", `messages[${i}].tool_calls 必须是数组`);
      }
      byteTokens += utf8ByteLength(JSON.stringify(msg.tool_calls)) + 12 * msg.tool_calls.length;
    }
    if (typeof msg.tool_call_id === "string") {
      byteTokens += utf8ByteLength(msg.tool_call_id) + 6;
    }
  }

  byteTokens += validateAndMeasureTools(input.tools);
  if (input.tool_choice !== undefined) {
    byteTokens += utf8ByteLength(JSON.stringify(input.tool_choice)) + 8;
  }
  if (input.reasoning_effort !== undefined || input.thinking !== undefined) {
    byteTokens += 32;
  }

  // 10% 安全余量（至少 +8 tokens），保证单字符/多字节/模板头不低估
  const margin = Math.max(8, Math.ceil(byteTokens * 0.1));
  return BigInt(byteTokens + margin);
}

export function planStrictSpaceTokenBudget(
  request: SpaceChatRequestInput,
  availableTokens: bigint,
  periodMonth: string,
): StrictTokenBudgetPlan {
  const contextWindow = MODEL_CONTEXT_WINDOWS[request.model];
  if (!contextWindow) {
    throw new SpaceDomainError(400, "INVALID_REQUEST", `未授权的个人模型: ${request.model}`);
  }

  const inputUpperBound = computeStrictInputTokenUpperBound(request);
  if (inputUpperBound > BigInt(contextWindow)) {
    throw new SpaceDomainError(
      400,
      "CONTEXT_LENGTH_EXCEEDED",
      `输入保守计数上界（${inputUpperBound}）超过模型上下文上限（${contextWindow}）`,
      {
        details: {
          model: request.model,
          input_upper_bound: String(inputUpperBound),
          context_window: contextWindow,
        },
      },
    );
  }

  let explicitMaxTokens: number | undefined;
  if (request.max_tokens !== undefined && request.max_tokens !== null) {
    if (typeof request.max_tokens !== "number" || !Number.isSafeInteger(request.max_tokens) || request.max_tokens <= 0) {
      throw new SpaceDomainError(400, "INVALID_REQUEST", "max_tokens 必须是正整数");
    }
    explicitMaxTokens = Math.min(request.max_tokens, MAX_ALLOWED_OUTPUT_TOKENS);
  }

  let minRequiredOutput = 1n;
  if (request.min_tokens !== undefined && request.min_tokens !== null) {
    if (typeof request.min_tokens !== "number" || !Number.isSafeInteger(request.min_tokens) || request.min_tokens < 1) {
      throw new SpaceDomainError(400, "INVALID_REQUEST", "min_tokens 必须是 >= 1 的整数");
    }
    minRequiredOutput = BigInt(request.min_tokens);
  }

  if (availableTokens < inputUpperBound + minRequiredOutput) {
    throw new SpaceDomainError(
      429,
      "QUOTA_EXHAUSTED",
      `${request.brandId} 本月可用个人 Token 余额不足`,
      {
        details: {
          brand_id: request.brandId,
          period_month: periodMonth,
          available_tokens: String(availableTokens),
          required_tokens: String(inputUpperBound + minRequiredOutput),
        },
      },
    );
  }

  const remainingOutputBudget = availableTokens - inputUpperBound;
  if (explicitMaxTokens !== undefined && BigInt(explicitMaxTokens) > remainingOutputBudget) {
    throw new SpaceDomainError(
      429,
      "QUOTA_EXHAUSTED",
      `${request.brandId} 剩余余额不足以覆盖显式指定的 max_tokens（${explicitMaxTokens}）`,
      {
        details: {
          brand_id: request.brandId,
          period_month: periodMonth,
          available_tokens: String(availableTokens),
          required_tokens: String(inputUpperBound + BigInt(explicitMaxTokens)),
        },
      },
    );
  }

  const defaultOutput = BigInt(DEFAULT_MAX_OUTPUT_TOKENS[request.brandId]);
  const effectiveMaxTokens = explicitMaxTokens !== undefined
    ? BigInt(explicitMaxTokens)
    : remainingOutputBudget < defaultOutput
      ? remainingOutputBudget
      : defaultOutput;

  return {
    inputUpperBound,
    effectiveMaxTokens,
    attemptReserveTokens: inputUpperBound + effectiveMaxTokens,
    contextWindow,
  };
}
