export interface SpaceErrorPayload {
  error: {
    code: string;
    message: string;
    retry_after: number | null;
    details: Record<string, unknown> | null;
    type?: string;
  };
  request_id: string;
}

export class SpaceDomainError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    message: string,
    public readonly options: {
      retryAfter?: number | null;
      details?: Record<string, unknown> | null;
      errorType?: string;
    } = {},
  ) {
    super(message);
    this.name = "SpaceDomainError";
  }

  toEnvelope(requestId: string, includeOpenAiType = false): SpaceErrorPayload {
    const type = includeOpenAiType ? (this.options.errorType ?? defaultOpenAiErrorType(this.httpStatus)) : undefined;
    return {
      error: {
        code: this.code,
        message: this.message,
        retry_after: this.options.retryAfter ?? null,
        details: this.options.details ?? null,
        ...(type ? { type } : {}),
      },
      request_id: requestId,
    };
  }
}

function defaultOpenAiErrorType(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 409) return "conflict_error";
  if (status === 422 || status === 400) return "invalid_request_error";
  if (status === 429) return "rate_limit_error";
  return "server_error";
}
