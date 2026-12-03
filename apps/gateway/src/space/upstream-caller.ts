import type { SpaceBrandId } from "@qianliu/contracts";
import type { SpaceIsolationPolicyRecord } from "@qianliu/database";
import type { SpaceEndpointResolution, SpaceEndpointResolver } from "./resource-endpoint-resolver.js";

export interface SpaceUpstreamInvokeInput {
  requestId: string;
  attemptId: string;
  brandId: SpaceBrandId;
  modelAlias: string;
  upstreamModel: string;
  resource: SpaceIsolationPolicyRecord;
  effectiveMaxTokens: bigint;
  body: Record<string, unknown>;
  stream: boolean;
  onSseChunk?: (chunk: Record<string, unknown>) => Promise<void> | void;
}

export type SpaceUpstreamOutcome =
  | {
      kind: "completed";
      httpStatus: number;
      responseBody: Record<string, unknown>;
      usage: { input: number; output: number; cache: number; reasoning: number };
    }
  | {
      kind: "zero_failure";
      httpStatus: number;
      errorBody: Record<string, unknown>;
    }
  | {
      kind: "not_dispatched";
      httpStatus: number;
      errorCode: string;
      message: string;
    }
  | {
      kind: "unknown";
      httpStatus: number;
      errorCode: string;
      message: string;
      committed: boolean;
    };

export interface SpaceUpstreamCaller {
  invoke(input: SpaceUpstreamInvokeInput): Promise<SpaceUpstreamOutcome>;
}

export interface HttpSpaceUpstreamEndpoint {
  baseUrl: string;
  apiKey: string;
}

const ZERO_FAILURE_PRE_REJECT_STATUSES = new Set([400, 401, 403, 404, 413, 422]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidUpstreamErrorJson(value: Record<string, unknown> | null): value is Record<string, unknown> {
  if (!value) return false;
  if (isPlainObject(value.error) || typeof value.error === "string") return true;
  if (typeof value.code === "string" || typeof value.message === "string") return true;
  return false;
}

export class HttpSpaceUpstreamCaller implements SpaceUpstreamCaller {
  constructor(
    private readonly endpointSource: Map<string, HttpSpaceUpstreamEndpoint> | SpaceEndpointResolver,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async resolveEndpoint(resourceId: string): Promise<SpaceEndpointResolution> {
    if (typeof this.endpointSource === "function") {
      return this.endpointSource(resourceId);
    }
    const found = this.endpointSource.get(resourceId);
    if (!found || !found.baseUrl.trim() || !found.apiKey.trim()) {
      return {
        ok: false,
        code: "UPSTREAM_ENDPOINT_UNCONFIGURED",
        message: "个人渠道上游端点未配置",
      };
    }
    return { ok: true, baseUrl: found.baseUrl, apiKey: found.apiKey };
  }

  async invoke(input: SpaceUpstreamInvokeInput): Promise<SpaceUpstreamOutcome> {
    const endpoint = await this.resolveEndpoint(input.resource.providerResourceId);
    if (!endpoint.ok) {
      return {
        kind: "not_dispatched",
        httpStatus: 503,
        errorCode: endpoint.code,
        message: endpoint.message,
      };
    }

    const requestBody = {
      ...input.body,
      model: input.upstreamModel,
      max_tokens: Number(input.effectiveMaxTokens),
      stream: input.stream,
      ...(input.stream ? { stream_options: { include_usage: true } } : {}),
    };

    let response: Response;
    try {
      response = await this.fetchImpl(`${endpoint.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${endpoint.apiKey}`,
          "x-request-id": input.requestId,
        },
        body: JSON.stringify(requestBody),
      });
    } catch {
      return {
        kind: "unknown",
        httpStatus: 502,
        errorCode: "UPSTREAM_TRANSPORT_ERROR",
        message: "上游请求传输异常",
        committed: false,
      };
    }

    if (!response.ok) {
      let parsedJson: Record<string, unknown> | null = null;
      try {
        const rawText = await response.text();
        const candidate = JSON.parse(rawText) as unknown;
        if (isPlainObject(candidate)) {
          parsedJson = candidate;
        }
      } catch {
        parsedJson = null;
      }

      const usage = parsedJson ? parseUsageObj(parsedJson.usage) : null;
      if (usage && usage.input + usage.output > 0) {
        return {
          kind: "completed",
          httpStatus: response.status,
          responseBody: parsedJson!,
          usage,
        };
      }
      if (usage && usage.input === 0 && usage.output === 0) {
        return {
          kind: "zero_failure",
          httpStatus: response.status,
          errorBody: parsedJson!,
        };
      }
      if (ZERO_FAILURE_PRE_REJECT_STATUSES.has(response.status) && isValidUpstreamErrorJson(parsedJson)) {
        return {
          kind: "zero_failure",
          httpStatus: response.status,
          errorBody: parsedJson,
        };
      }
      return {
        kind: "unknown",
        httpStatus: response.status >= 500 ? response.status : 502,
        errorCode: response.status >= 500 ? "UPSTREAM_HTTP_ERROR" : "UPSTREAM_OUTCOME_UNKNOWN",
        message: `上游返回 HTTP ${response.status} 且无明确未消费证据`,
        committed: true,
      };
    }

    if (!input.stream) {
      try {
        const json = (await response.json()) as Record<string, unknown>;
        const usage = parseUsageObj(json.usage);
        if (!usage) {
          return {
            kind: "unknown",
            httpStatus: 502,
            errorCode: "UPSTREAM_USAGE_MISSING",
            message: "上游响应缺少有效 usage 字段",
            committed: true,
          };
        }
        return { kind: "completed", httpStatus: response.status, responseBody: json, usage };
      } catch {
        return {
          kind: "unknown",
          httpStatus: 502,
          errorCode: "UPSTREAM_INVALID_JSON",
          message: "上游响应 JSON 解析失败",
          committed: false,
        };
      }
    }

    return parseSpaceSseStream(response, input.onSseChunk);
  }
}

async function parseSpaceSseStream(
  response: Response,
  onSseChunk?: (chunk: Record<string, unknown>) => Promise<void> | void,
): Promise<SpaceUpstreamOutcome> {
  if (!response.body) {
    return {
      kind: "unknown",
      httpStatus: 502,
      errorCode: "UPSTREAM_EMPTY_STREAM",
      message: "上游流式响应体为空",
      committed: false,
    };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawDone = false;
  let sawUsage = false;
  let committed = false;
  let usage = { input: 0, output: 0, cache: 0, reasoning: 0 };
  const chunks: Record<string, unknown>[] = [];

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let idx = buffer.indexOf("\n\n");
      while (idx >= 0) {
        const event = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const data = event
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data === "[DONE]") {
          sawDone = true;
        } else if (data) {
          let parsed: Record<string, unknown>;
          try {
            parsed = JSON.parse(data) as Record<string, unknown>;
          } catch {
            return {
              kind: "unknown",
              httpStatus: 502,
              errorCode: "UPSTREAM_CORRUPTED_SSE",
              message: "上游流式帧损坏",
              committed,
            };
          }
          if (parsed.error !== undefined) {
            const errUsage = parseUsageObj(parsed.usage);
            if (errUsage && errUsage.input + errUsage.output > 0) {
              return { kind: "completed", httpStatus: 502, responseBody: parsed, usage: errUsage };
            }
            return {
              kind: "unknown",
              httpStatus: 502,
              errorCode: "UPSTREAM_STREAM_ERROR",
              message: "上游流式返回错误帧",
              committed,
            };
          }
          const frameUsage = parseUsageObj(parsed.usage);
          if (frameUsage) {
            usage = frameUsage;
            sawUsage = true;
          }
          chunks.push(parsed);
          if (onSseChunk) {
            await onSseChunk(parsed);
          }
          committed = true;
        }
        idx = buffer.indexOf("\n\n");
      }
    }
  } catch {
    return {
      kind: "unknown",
      httpStatus: 502,
      errorCode: "UPSTREAM_STREAM_ABORTED",
      message: "上游流式传输中断",
      committed,
    };
  }

  if (!sawDone || !sawUsage) {
    return {
      kind: "unknown",
      httpStatus: 502,
      errorCode: "UPSTREAM_INCOMPLETE_STREAM",
      message: "上游流未完整结束或缺少 usage 尾帧",
      committed,
    };
  }

  return {
    kind: "completed",
    httpStatus: 200,
    responseBody: {
      id: `chatcmpl_${Date.now()}`,
      object: "chat.completion",
      usage: {
        prompt_tokens: usage.input,
        completion_tokens: usage.output,
        total_tokens: usage.input + usage.output,
      },
      chunks_count: chunks.length,
    },
    usage,
  };
}

function parseUsageObj(raw: unknown): { input: number; output: number; cache: number; reasoning: number } | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  if (
    typeof u.prompt_tokens !== "number" ||
    !Number.isSafeInteger(u.prompt_tokens) ||
    u.prompt_tokens < 0 ||
    typeof u.completion_tokens !== "number" ||
    !Number.isSafeInteger(u.completion_tokens) ||
    u.completion_tokens < 0
  ) {
    return null;
  }
  const pDetails = (u.prompt_tokens_details && typeof u.prompt_tokens_details === "object"
    ? u.prompt_tokens_details
    : {}) as Record<string, unknown>;
  const cDetails = (u.completion_tokens_details && typeof u.completion_tokens_details === "object"
    ? u.completion_tokens_details
    : {}) as Record<string, unknown>;
  const cacheRaw = u.prompt_cache_hit_tokens ?? pDetails.cached_tokens ?? u.cached_tokens ?? 0;
  const reasoningRaw = cDetails.reasoning_tokens ?? u.reasoning_tokens ?? 0;
  return {
    input: u.prompt_tokens,
    output: u.completion_tokens,
    cache: typeof cacheRaw === "number" && Number.isSafeInteger(cacheRaw) && cacheRaw >= 0 ? cacheRaw : 0,
    reasoning: typeof reasoningRaw === "number" && Number.isSafeInteger(reasoningRaw) && reasoningRaw >= 0 ? reasoningRaw : 0,
  };
}
