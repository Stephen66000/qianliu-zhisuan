import { createHash } from "node:crypto";
import {
  MAX_REVOCATION_PROPAGATION_MS,
  SPACE_AUDIENCE,
  SPACE_REQUIRED_SCOPES,
  type SpaceAuthInvalidateRequest,
  type SpaceIntrospectInactiveReason,
  type SpaceIntrospectResponse,
} from "@qianliu/contracts";
import type { SpaceStore } from "@qianliu/database";
import { SpaceDomainError } from "@qianliu/domain";

export interface VerifiedSpaceIdentity {
  issuer: string;
  accountId: string;
  deviceSessionId: string;
  audience: string;
  scope: string;
  expMs: number;
  verifiedAtMs: number;
}

interface CachedTokenEntry {
  identity: VerifiedSpaceIdentity;
  cacheExpiresAtMs: number;
}

export interface SpaceAuthVerifierOptions {
  store: SpaceStore;
  spacePublicOrigin: string;
  introspectUrl: string | null;
  internalSharedSecret: string | null;
  fetchImpl?: typeof fetch;
  nowFn?: () => Date;
  introspectTimeoutMs?: number;
}

export class SpaceAuthVerifier {
  private readonly cache = new Map<string, CachedTokenEntry>();
  private readonly accountBarriers = new Map<string, number>();
  private readonly deviceBarriers = new Map<string, number>();
  private globalTermsBarrierMs = 0;

  constructor(private readonly opts: SpaceAuthVerifierOptions) {}

  private nowMs(): number {
    return (this.opts.nowFn ?? (() => new Date()))().getTime();
  }

  private tokenDigest(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  invalidate(req: SpaceAuthInvalidateRequest): void {
    const now = this.nowMs();
    const parsedTs = Date.parse(req.invalidated_at);
    const barrierMs = Number.isFinite(parsedTs) ? Math.max(parsedTs, now) : now;

    if (req.reason === "mandatory_terms_effective") {
      this.globalTermsBarrierMs = Math.max(this.globalTermsBarrierMs, barrierMs);
      this.cache.clear();
      return;
    }

    if (req.device_session_id) {
      const prev = this.deviceBarriers.get(req.device_session_id) ?? 0;
      this.deviceBarriers.set(req.device_session_id, Math.max(prev, barrierMs));
      for (const [key, entry] of this.cache.entries()) {
        if (entry.identity.deviceSessionId === req.device_session_id) {
          this.cache.delete(key);
        }
      }
    }

    if (req.account_id && (req.scope === "all_devices" || req.reason === "account_disabled" || req.reason === "all_devices_revoked")) {
      const prev = this.accountBarriers.get(req.account_id) ?? 0;
      this.accountBarriers.set(req.account_id, Math.max(prev, barrierMs));
      for (const [key, entry] of this.cache.entries()) {
        if (entry.identity.accountId === req.account_id) {
          this.cache.delete(key);
        }
      }
    }
  }

  private async isEntryInvalidatedByBarrier(entry: CachedTokenEntry): Promise<boolean> {
    const verifiedAt = entry.identity.verifiedAtMs;
    if (this.globalTermsBarrierMs >= verifiedAt) return true;
    if ((this.accountBarriers.get(entry.identity.accountId) ?? 0) >= verifiedAt) return true;
    if ((this.deviceBarriers.get(entry.identity.deviceSessionId) ?? 0) >= verifiedAt) return true;

    const stored = await this.opts.store.getAuthInvalidationBarriers({
      issuer: entry.identity.issuer,
      accountId: entry.identity.accountId,
      deviceSessionId: entry.identity.deviceSessionId,
    });
    if (stored.globalTermsInvalidatedAfter && stored.globalTermsInvalidatedAfter.getTime() >= verifiedAt) {
      return true;
    }
    if (stored.accountInvalidatedAfter && stored.accountInvalidatedAfter.getTime() >= verifiedAt) {
      return true;
    }
    if (stored.deviceInvalidatedAfter && stored.deviceInvalidatedAfter.getTime() >= verifiedAt) {
      return true;
    }
    return false;
  }

  async verifyAccessToken(token: string, requestId: string): Promise<VerifiedSpaceIdentity> {
    if (!token || token.trim().length === 0) {
      throw new SpaceDomainError(401, "ACCESS_TOKEN_INVALID", "缺少有效的个人访问令牌");
    }
    const digest = this.tokenDigest(token);
    const now = this.nowMs();
    const cached = this.cache.get(digest);
    if (cached && now < cached.cacheExpiresAtMs && !(await this.isEntryInvalidatedByBarrier(cached))) {
      return cached.identity;
    }
    this.cache.delete(digest);

    if (!this.opts.introspectUrl || !this.opts.internalSharedSecret) {
      throw this.unverifiableError();
    }

    const fetchFn = this.opts.fetchImpl ?? fetch;
    const timeoutMs = this.opts.introspectTimeoutMs ?? 3000;
    let response: Response;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        response = await fetchFn(this.opts.introspectUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-space-internal-auth": this.opts.internalSharedSecret,
            "x-request-id": requestId,
          },
          body: JSON.stringify({
            token,
            token_type_hint: "access_token",
            expected_audience: SPACE_AUDIENCE,
            required_scopes: [...SPACE_REQUIRED_SCOPES],
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch {
      throw this.unverifiableError();
    }

    if (!response.ok) {
      throw this.unverifiableError();
    }

    let payload: SpaceIntrospectResponse;
    try {
      payload = (await response.json()) as SpaceIntrospectResponse;
    } catch {
      throw this.unverifiableError();
    }

    if (!payload.active) {
      throw this.mapInactiveReason(payload);
    }

    if (payload.audience !== SPACE_AUDIENCE) {
      throw new SpaceDomainError(401, "INVALID_AUDIENCE", "访问令牌受众不匹配");
    }
    const scopes = new Set((payload.scope ?? "").split(/\s+/u).filter(Boolean));
    for (const requiredScope of SPACE_REQUIRED_SCOPES) {
      if (!scopes.has(requiredScope)) {
        throw new SpaceDomainError(403, "INSUFFICIENT_SCOPE", `访问令牌缺少权限范围 ${requiredScope}`);
      }
    }
    if (!payload.account_id || !payload.device_session_id) {
      throw new SpaceDomainError(401, "ACCESS_TOKEN_INVALID", "访问令牌缺少主体或设备会话标识");
    }

    const verifiedAtMs = this.nowMs();
    const parsedExp = payload.exp ? Date.parse(payload.exp) : verifiedAtMs + MAX_REVOCATION_PROPAGATION_MS;
    const expMs = Number.isFinite(parsedExp) ? parsedExp : verifiedAtMs + MAX_REVOCATION_PROPAGATION_MS;
    if (expMs <= verifiedAtMs) {
      throw new SpaceDomainError(401, "ACCESS_TOKEN_EXPIRED", "访问令牌已过期");
    }

    const identity: VerifiedSpaceIdentity = {
      issuer: payload.issuer ?? this.opts.spacePublicOrigin,
      accountId: payload.account_id,
      deviceSessionId: payload.device_session_id,
      audience: payload.audience,
      scope: payload.scope ?? "",
      expMs,
      verifiedAtMs,
    };

    const candidateEntry: CachedTokenEntry = {
      identity,
      cacheExpiresAtMs: Math.min(verifiedAtMs + MAX_REVOCATION_PROPAGATION_MS, expMs),
    };
    if (!(await this.isEntryInvalidatedByBarrier(candidateEntry))) {
      this.cache.set(digest, candidateEntry);
    }
    return identity;
  }

  async verifyForDispatch(token: string, requestId: string): Promise<VerifiedSpaceIdentity> {
    return this.verifyAccessToken(token, requestId);
  }

  private unverifiableError(): SpaceDomainError {
    return new SpaceDomainError(
      503,
      "AUTH_STATUS_UNVERIFIABLE",
      "身份状态暂不可核验，已暂停新的个人权益领取与模型调用。",
      {
        retryAfter: 5,
        details: { max_revocation_propagation_ms: MAX_REVOCATION_PROPAGATION_MS },
      },
    );
  }

  private mapInactiveReason(payload: SpaceIntrospectResponse): SpaceDomainError {
    const reason: SpaceIntrospectInactiveReason = payload.inactive_reason ?? "ACCESS_TOKEN_INVALID";
    if (reason === "TERMS_CONSENT_REQUIRED") {
      return new SpaceDomainError(
        403,
        "TERMS_CONSENT_REQUIRED",
        "服务条款已更新且需立即确认，请前往网页端同意最新条款后再继续。",
        {
          details: {
            enforcement_mode: payload.terms_status?.enforcement_mode ?? "required_from",
            effective_from: payload.terms_status?.effective_from ?? null,
            required_terms: payload.terms_status?.required_terms ?? null,
            restricted_actions: ["accept_terms", "logout", "read_terms"],
          },
        },
      );
    }
    if (reason === "ACCOUNT_DISABLED") {
      return new SpaceDomainError(403, "ACCOUNT_DISABLED", "Space 账号已停用");
    }
    if (reason === "INSUFFICIENT_SCOPE") {
      return new SpaceDomainError(403, "INSUFFICIENT_SCOPE", "访问令牌缺少必需权限范围");
    }
    return new SpaceDomainError(401, reason, `访问令牌已失效（${reason}）`);
  }
}
