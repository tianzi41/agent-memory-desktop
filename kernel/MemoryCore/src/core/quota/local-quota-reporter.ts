/**
 * LocalQuotaReporter — 无私有 integrations/ 子模块时的本地配额/权益实现。
 *
 * 与 NoopQuotaReporter 的区别：不再是"完全无感"的空实现。
 *   - fetchQuota 仍返回 null（本地版没有远程配额源，QuotaManager 视为无限额）；
 *   - reportUsage 仅在 debug 记录本地用量；
 *   - 暴露 getEntitlementStatus()：把 LLM 健康模块识别到的鉴权/订阅类失败
 *     作为本地可见的权益异常，供 /health 与管理网页展示。
 *
 * 这样启动时即使 integrations/factory 缺失，配额/订阅异常也不是"静默 Noop"，
 * 而是能在本地被识别与告警。
 */
import type { IQuotaReporter, QuotaSnapshot } from "../abstractions/index.js";
import { llmHealthSnapshot } from "../health/llm-health.js";

export interface LocalEntitlementStatus {
  mode: "local";
  /** 最近一次鉴权/订阅类失败时间（ISO），无则 null。 */
  last_entitlement_failure_at: string | null;
  /** 是否存在活跃的鉴权/订阅告警。 */
  entitlement_alert: boolean;
  last_error: string | null;
}

export class LocalQuotaReporter implements IQuotaReporter {
  private readonly logger?: { debug?: (msg: string) => void; info?: (msg: string) => void };

  constructor(logger?: { debug?: (msg: string) => void; info?: (msg: string) => void }) {
    this.logger = logger;
  }

  async fetchQuota(_instanceId: string): Promise<QuotaSnapshot | null> {
    // 本地部署没有远程配额源：null = 无限额。权益异常走 getEntitlementStatus()。
    return null;
  }

  async reportUsage(
    instanceId: string,
    memoryDelta: number,
    creditDelta: number,
    level: "L0" | "L1" | "L2" | "L3" | "Skill",
  ): Promise<void> {
    this.logger?.debug?.(
      `[local-quota] usage instance=${instanceId} level=${level} memory=${memoryDelta} credit=${creditDelta}`,
    );
  }

  /** 本地识别到的鉴权/订阅状态（由 LLM 健康模块提供）。 */
  getEntitlementStatus(): LocalEntitlementStatus {
    const snap = llmHealthSnapshot();
    const alert = snap.alerts.find((a) => a.kind === "auth_subscription");
    return {
      mode: "local",
      last_entitlement_failure_at: snap.last_kind === "auth_subscription" ? snap.last_failure_at : null,
      entitlement_alert: !!alert,
      last_error: alert?.detail ?? (snap.last_kind === "auth_subscription" ? snap.last_error : null),
    };
  }
}
