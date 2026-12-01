export class CommunityError extends Error {
  constructor(message, { status = 400, code = "COMMUNITY_ERROR", requestId, submitted = false, notAccepted } = {}) {
    super(message);
    this.name = "CommunityError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.submitted = submitted;
    this.notAccepted = notAccepted;
  }
}

export function errorMessage(body, fallback) {
  const message = typeof body?.error === "string" ? body.error : body?.error?.message ?? body?.message;
  return typeof message === "string" && message.trim() ? message.slice(0, 500) : fallback;
}

export function errorResponse(error) {
  const known = error instanceof CommunityError;
  // A transport failure after submission is 409, not a retryable 5xx.
  const status = known ? error.status : 409;
  const detail = known ? error.message : "社区适配器请求未完成。请先查询已有任务，勿直接重新提交。";
  // Magpie displays error.message; keep the recovery ID visible there as well.
  const message = detail + (error.requestId ? ` 原任务编号：${error.requestId}` : "");
  return Response.json({ error: {
    message,
    type: "zhangyu_community_error",
    code: known ? error.code : "COMMUNITY_TRANSPORT_ERROR",
    ...(error.requestId ? { request_id: error.requestId } : {}),
    ...(error.submitted ? { submitted: true } : {}),
  } }, { status, headers: { "X-Magpie-Sign-In": status === 401 ? "expired" : "kept" } });
}
