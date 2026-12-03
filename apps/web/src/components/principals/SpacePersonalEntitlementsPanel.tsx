import { useState } from "react";
import { Link } from "react-router-dom";
import { Users } from "lucide-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { post } from "../../api/client";
import { QUERY_KEYS, usePrincipalSpaceEntitlements } from "../../api/hooks";
import type { Principal } from "../../api/types";
import { StatusTag } from "../dashboard/StatusTag";
import { QueryGate } from "../states/QueryGate";
import { Button } from "../ui/Button";
import { INPUT_CLASS } from "../writes/FormField";
import { formatCount } from "../../lib/format";

const BRAND_LABEL: Record<"deepseek" | "zhipu", string> = {
  deepseek: "DeepSeek",
  zhipu: "智谱 GLM",
};

const ENTITLEMENT_STATUS_LABEL: Record<string, string> = {
  sync_pending: "准备中",
  claimable: "未领取",
  active: "可用",
  exhausted: "已耗尽",
  expired: "已过期",
  breaker_blocked: "账务熔断",
  pool_paused: "总盘暂停",
  principal_disabled: "主体停用",
};

export function SpacePersonalEntitlementsPanel({ principal }: { principal: Principal }) {
  const [periodMonth, setPeriodMonth] = useState("");
  const [resolveReason, setResolveReason] = useState("");
  const queryClient = useQueryClient();
  const query = usePrincipalSpaceEntitlements(principal.id, periodMonth || undefined);

  const resolveBreaker = useMutation({
    mutationFn: ({ breakerId, reason }: { breakerId: string; reason: string }) =>
      post(`/principals/${principal.id}/space-breakers/${breakerId}/resolve`, { reason }),
    onSuccess: () => {
      setResolveReason("");
      void queryClient.invalidateQueries({
        queryKey: QUERY_KEYS.spaceEntitlements(principal.id, periodMonth || undefined),
      });
    },
  });

  const data = query.data;
  const openBreakers = (data?.breakers ?? []).filter((b) => b.status === "OPEN");

  return (
    <section
      aria-label="Space 个人两品牌权威用量"
      className="mt-6 rounded-xl border border-ql-border bg-ql-surface p-5"
    >
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[15px] font-semibold text-ql-fg">
            {principal.name} · Space 个人月度权益与权威用量
          </h2>
          <p className="mt-0.5 text-[13px] text-ql-fg-secondary">
            仅按规范化输入＋输出 RAW_TOKEN 计量（不展示秘钥明文）。
            {data?.principal.account_id ? ` Space 账号: ${data.principal.account_id}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-2 text-[13px] text-ql-fg-secondary">
            账期
            <input
              aria-label="查询账期"
              className={`${INPUT_CLASS} h-8 w-32`}
              onChange={(event) => setPeriodMonth(event.target.value)}
              placeholder="YYYY-MM"
              value={periodMonth}
            />
          </label>
          <Link
            className="rounded-md px-2.5 py-1.5 text-[13px] font-medium text-ql-action hover:bg-ql-action-soft"
            to={`/usage?tab=details&principal_id=${principal.id}`}
          >
            查看请求明细
          </Link>
        </div>
      </div>

      <QueryGate
        emptyDescription="暂无该月份个人权益记录。"
        emptyIcon={Users}
        emptyTitle="暂无权益记录"
        error={query.error}
        isEmpty={!data || data.periods.length === 0}
        isLoading={query.isLoading}
        loadingRows={2}
        onRetry={() => void query.refetch()}
      >
        <div className="grid gap-4 md:grid-cols-2">
          {(data?.periods ?? []).map((item) => (
            <div
              className="rounded-lg border border-ql-border-zone bg-ql-surface-subtle p-4"
              key={item.brand_id}
            >
              <div className="mb-3 flex items-center justify-between">
                <div>
                  <span className="text-[14px] font-semibold text-ql-fg">
                    {BRAND_LABEL[item.brand_id]}
                  </span>
                  <span className="ml-2 text-[12px] text-ql-fg-tertiary">
                    {item.period_month} · {item.allowed_models.join(" / ")}
                  </span>
                </div>
                <StatusTag tone={item.status === "active" ? "neutral" : "danger"}>
                  {ENTITLEMENT_STATUS_LABEL[item.status] ?? item.status}
                </StatusTag>
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[13px]">
                <dt className="text-ql-fg-secondary">授予额</dt>
                <dd className="text-right font-medium text-ql-fg">{formatCount(item.granted_tokens)}</dd>
                <dt className="text-ql-fg-secondary">已确认实际</dt>
                <dd className="text-right text-ql-fg">{formatCount(item.confirmed_actual_tokens)}</dd>
                <dt className="text-ql-fg-secondary">实际扣额</dt>
                <dd className="text-right text-ql-fg">{formatCount(item.actual_deducted_tokens)}</dd>
                <dt className="text-ql-fg-secondary">估算核销扣额</dt>
                <dd className="text-right text-ql-fg">{formatCount(item.estimated_writeoff_deducted_tokens)}</dd>
                <dt className="text-ql-fg-secondary">调整冲正</dt>
                <dd className="text-right text-ql-fg">{formatCount(item.adjustments_tokens)}</dd>
                <dt className="text-ql-fg-secondary">有效预占</dt>
                <dd className="text-right text-ql-fg">{formatCount(item.active_reserved_tokens)}</dd>
                <dt className="text-ql-fg-secondary">当前可用</dt>
                <dd className="text-right font-semibold text-ql-fg">{formatCount(item.available_tokens)}</dd>
                <dt className="text-ql-fg-secondary">实际超额 / 占用超限</dt>
                <dd className="text-right text-ql-fg">
                  {formatCount(item.actual_overage_tokens)} / {formatCount(item.budget_overcommit_tokens)}
                </dd>
                <dt className="text-ql-fg-secondary">账期质量</dt>
                <dd className="text-right text-ql-fg">{item.period_quality}</dd>
              </dl>
            </div>
          ))}
        </div>

        {openBreakers.length > 0 ? (
          <div className="mt-4 rounded-lg border border-ql-border bg-ql-surface-subtle p-4">
            <h3 className="text-[13px] font-semibold text-ql-fg">待解除的账务／总盘熔断</h3>
            <div className="mt-2 space-y-2">
              {openBreakers.map((breaker) => (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-ql-border-zone bg-ql-surface p-2.5 text-[13px]"
                  key={breaker.id}
                >
                  <div>
                    <span className="font-medium text-ql-fg">{breaker.scope}</span>
                    {breaker.brand_id ? <span className="ml-2 text-ql-fg-secondary">({breaker.brand_id})</span> : null}
                    <div className="text-ql-fg-tertiary">{breaker.reason}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      aria-label={`解除原因-${breaker.id}`}
                      className={`${INPUT_CLASS} h-8 w-52`}
                      onChange={(event) => setResolveReason(event.target.value)}
                      placeholder="填写解除审计原因"
                      value={resolveReason}
                    />
                    <Button
                      data-write-action
                      disabled={!resolveReason.trim() || resolveBreaker.isPending}
                      onClick={() =>
                        resolveBreaker.mutate({ breakerId: breaker.id, reason: resolveReason.trim() })
                      }
                      size="sm"
                      type="button"
                      variant="secondary"
                    >
                      解除熔断
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </QueryGate>
    </section>
  );
}
