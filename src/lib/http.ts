import { Composio } from "@composio/core";
import type { StructuredLogSink } from "./logger";
import type { ApiResult } from "./classifier";
import { needsRetry } from "./classifier";
import { HTTP_RETRY_LIMIT, HTTP_TIMEOUT_MS, HTTP_BACKOFF_BASE_MS } from "../constants";

export async function dispatchWithRetries(
  composio: Composio,
  accountId: string,
  endpoint: string,
  method: string,
  params?: { in: "query" | "header"; name: string; value: unknown }[],
  body?: unknown,
  log?: StructuredLogSink,
): Promise<ApiResult> {
  let lastResult: ApiResult = { status: 0, error: "No attempts" };

  for (let attempt = 1; attempt <= HTTP_RETRY_LIMIT; attempt++) {
    const started = Date.now();
    lastResult = await dispatchOnce(composio, accountId, endpoint, method, params, body);
    const duration = Date.now() - started;
    log?.trace(
      "request",
      `Attempt ${attempt}/${HTTP_RETRY_LIMIT}: ${method} ${endpoint} -> ${lastResult.status}`,
      {
        bodyPreview: typeof body === "object" ? JSON.stringify(body).substring(0, 150) : body,
        hasData: !!lastResult.data,
        proxyFailure: lastResult.proxyFailure,
      },
      duration
    );

    if (!needsRetry(lastResult)) return lastResult;

    if (attempt < HTTP_RETRY_LIMIT) {
      const delay = HTTP_BACKOFF_BASE_MS * Math.pow(2, attempt - 1);
      log?.warn("retry", `Retrying after ${delay}ms due to ${lastResult.status}`);
      await new Promise((res) => setTimeout(res, delay));
    }
  }

  return lastResult;
}

async function dispatchOnce(
  composio: Composio,
  accountId: string,
  endpoint: string,
  method: string,
  params?: { in: "query" | "header"; name: string; value: unknown }[],
  body?: unknown,
): Promise<ApiResult> {
  try {
    const request: Record<string, unknown> = {
      endpoint,
      method: method as "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
      connectedAccountId: accountId,
    };
    if (params && params.length > 0) request.parameters = params;
    if (body !== undefined) request.body = body;

    const response = await awaitWithTimeout(composio.tools.proxyExecute(request), HTTP_TIMEOUT_MS);
    const htmlError = typeof response?.data === "string" && response.data.includes("<!DOCTYPE");
    return {
      status: response?.status ?? 0,
      data: htmlError ? null : response?.data,
      error: htmlError ? "API returned HTML error page" : undefined,
      proxyFailure: false,
    };
  } catch (err: any) {
    const message = err?.message || String(err);
    if (message.includes("timeout") || message.includes("ECONNREFUSED") || message.includes("ConnectedAccount")) {
      return { status: 0, error: message, proxyFailure: true };
    }

    const statusMatch = message.match(/^(\d{3})\s/);
    if (statusMatch) {
      const code = Number(statusMatch[1]);
      let data: unknown = null;
      try {
        const jsonStart = message.indexOf("{");
        if (jsonStart > -1) data = JSON.parse(message.substring(jsonStart));
      } catch {
        data = null;
      }
      return { status: code, data, error: message, proxyFailure: false };
    }

    return { status: 0, error: message, proxyFailure: true };
  }
}

function awaitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Request timeout after ${timeoutMs}ms`)), timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}
