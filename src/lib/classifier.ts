import type { EndpointVerdict } from "../types";

export type HttpObservation = {
  status: number;
  data?: unknown;
  error?: string;
  proxyFailure?: boolean;
};

export type ApiResult = HttpObservation;

export function translateOutcome(result: HttpObservation): EndpointVerdict {
  if (result.proxyFailure) return "error";
  if (result.status >= 200 && result.status < 300) return "valid";
  if (result.status === 404 || result.status === 405) return "invalid_endpoint";
  if (result.status === 401 || result.status === 403) return "insufficient_scopes";
  if (result.data && typeof result.data === "object") {
    const text = JSON.stringify(result.data).toLowerCase();
    if (text.includes("insufficient") || text.includes("forbidden") || text.includes("not authorized")) {
      return "insufficient_scopes";
    }
    if (text.includes("not implemented") || text.includes("method not allowed")) {
      return "invalid_endpoint";
    }
  }
  return "error";
}

export function needsRetry(result: HttpObservation): boolean {
  if (result.proxyFailure) return true;
  if (result.status === 429) return true;
  if (result.status >= 500 && result.status < 600) return true;
  return false;
}

export function isCallerIssue(result: HttpObservation): boolean {
  return result.status === 400 || result.status === 422;
}

export function looksStructuredError(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  if (typeof obj.code === "number" && typeof obj.message === "string") return true;
  if (typeof obj.status === "number" && typeof obj.message === "string") return true;
  if (obj.error && typeof obj.error === "object") return true;
  return false;
}

export function scrubPayload(data: unknown): unknown {
  if (data == null) return null;
  try {
    let text = JSON.stringify(data);
    text = text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[REDACTED_EMAIL]");
    text = text.replace(/\+?[0-9]{10,15}/g, "[REDACTED_PHONE]");
    if (text.length > 3000) {
      return { preview: text.substring(0, 1500) + "...", truncated: true, bytes: text.length };
    }
    return JSON.parse(text);
  } catch {
    return data;
  }
}

export function composeSummary(
  method: string,
  path: string,
  status: EndpointVerdict,
  httpStatus: number | null,
  result: HttpObservation,
  requiredScopes: string[],
): string {
  const prefix = `${method} ${path}`;
  switch (status) {
    case "valid":
      return `${prefix} returned HTTP ${httpStatus} — endpoint responded successfully.`;
    case "invalid_endpoint":
      return `${prefix} returned HTTP ${httpStatus} — path or method is not implemented by the API.`;
    case "insufficient_scopes":
      return `${prefix} returned HTTP ${httpStatus} — account is missing required scopes (${requiredScopes.join(", ")}).`;
    case "error":
    default:
      return `${prefix} returned HTTP ${httpStatus} — ${result.error || "request failed"}.`;
  }
}
