/**
 * 统一失败分类：把 LLM / 网络 / 鉴权错误收敛成封闭集合，
 * 供 LLM 健康告警与项目事实失败账本共用。
 */
export type FailureClass =
  | "empty_output"      // 模型返回空正文（reasoning / maxTokens 截断的典型表现）
  | "length_truncated"  // 输出被长度上限截断
  | "auth_subscription" // 鉴权 / 订阅 / 配额问题
  | "network_timeout"   // 网络不可达 / 超时
  | "unknown";

/** 从错误文本推断失败分类（只看文本，不做 IO）。 */
export function classifyFailureText(text: string): FailureClass {
  const s = String(text || "");
  if (/subscription|订阅|quota|配额|balance|余额|insufficient|credit|欠费|401|403|unauthori[sz]ed|forbidden|invalid api key|api key/i.test(s)) {
    return "auth_subscription";
  }
  if (/timeout|timed out|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|network|网络|cannot connect|connection refused|bad port|socket hang up|aborted|abort/i.test(s)) {
    return "network_timeout";
  }
  // 空输出优先于长度截断：错误文本常同时包含"maxTokens 截断"的解释，
  // 但直接现象是正文为空，分类应落在 empty_output。
  if (/空输出|empty output|empty response/i.test(s)) {
    return "empty_output";
  }
  if (/max[_ ]?tokens|maxTokens|truncat|截断|length limit|context length|too long/i.test(s)) {
    return "length_truncated";
  }
  return "unknown";
}

/** 分类的中文可读名（用于告警文案）。 */
export function failureClassLabel(c: FailureClass): string {
  switch (c) {
    case "empty_output": return "模型返回空输出";
    case "length_truncated": return "模型输出被长度截断";
    case "auth_subscription": return "模型鉴权/订阅异常";
    case "network_timeout": return "模型接口网络超时/不可达";
    default: return "模型调用失败";
  }
}
