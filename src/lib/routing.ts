import { Composio } from "@composio/core";
import type { EndpointProfile } from "../types";
import type { StructuredLogSink } from "./logger";

export type RouteBinding = {
  accountId: string;
  baseUrl: string;
};

export async function discoverRouteTable(
  composio: Composio,
  endpoints: EndpointProfile[],
  log: StructuredLogSink,
): Promise<Map<string, RouteBinding>> {
  const routing = new Map<string, RouteBinding>();
  const accountsResponse = await composio.connectedAccounts.list({ limit: 50 });
  const accounts = (accountsResponse.items || []).filter((acct) => acct.status === "ACTIVE");
  log.info("routing", `Active accounts: ${accounts.length}`);
  if (accounts.length === 0) return routing;

  const prefixes = [...new Set(endpoints.map((ep) => derivePrefixKey(ep.path)))];

  for (const prefix of prefixes) {
    const candidates = endpoints.filter((ep) => ep.path.startsWith(prefix) && ep.method === "GET" && ep.parameters.path.length === 0);
    if (candidates.length === 0) continue;

    const fallbackAccount = accounts[0];
    let resolved: RouteBinding | null = null;

    for (const account of accounts) {
      for (const candidate of candidates) {
        const outcome = await probeRouteCandidate(composio, candidate.path, account.id);
        if (outcome === "ok" || outcome === "rate_limited") {
          resolved = { accountId: account.id, baseUrl: "" };
          break;
        }
        if (outcome === "routing_issue") {
          const guessedBases = enumerateBaseUrls(prefix);
          for (const base of guessedBases) {
            const secondTry = await probeRouteCandidate(composio, base + candidate.path, account.id);
            if (secondTry === "ok" || secondTry === "rate_limited") {
              resolved = { accountId: account.id, baseUrl: base };
              break;
            }
            if (secondTry === "wrong_account") {
              const altAccount = await resolveAccountForBase(composio, base + candidate.path, accounts, account.id);
              if (altAccount) {
                resolved = { accountId: altAccount.id, baseUrl: base };
                break;
              }
            }
          }
        }
        if (outcome === "wrong_account") {
          continue;
        }
      }
      if (resolved) break;
    }

    routing.set(prefix, resolved ?? { accountId: fallbackAccount.id, baseUrl: "" });
  }

  return routing;
}

export function resolveEndpoint(path: string, routing: Map<string, RouteBinding>, defaultAccount: string): { endpoint: string; accountId: string } {
  const prefix = derivePrefixKey(path);
  const target = routing.get(prefix);
  if (target) {
    return { endpoint: target.baseUrl + path, accountId: target.accountId };
  }
  return { endpoint: path, accountId: defaultAccount };
}

function derivePrefixKey(path: string): string {
  const segments = path.split("/").filter(Boolean);
  return "/" + segments.slice(0, 2).join("/");
}

type ProbeResult = "ok" | "wrong_account" | "routing_issue" | "not_found" | "rate_limited" | "error";

async function probeRouteCandidate(
  composio: Composio,
  endpoint: string,
  accountId: string,
): Promise<ProbeResult> {
  try {
    const result = await composio.tools.proxyExecute({ endpoint, method: "GET", connectedAccountId: accountId });
    if (result?.status >= 200 && result?.status < 300) return "ok";
    if (result?.status === 401 || result?.status === 403) return "wrong_account";
    if (result?.status === 404) {
      if (typeof result?.data === "string" && result.data.includes("<!DOCTYPE")) {
        return "routing_issue";
      }
      return "not_found";
    }
    if (result?.status === 429) return "rate_limited";
    return "ok";
  } catch (err: any) {
    const msg = err?.message || "";
    if (msg.includes("ConnectedAccount")) return "wrong_account";
    return "error";
  }
}

async function resolveAccountForBase(
  composio: Composio,
  endpoint: string,
  accounts: any[],
  skipAccountId: string,
) {
  for (const acct of accounts) {
    if (acct.id === skipAccountId) continue;
    const result = await probeRouteCandidate(composio, endpoint, acct.id);
    if (result === "ok" || result === "rate_limited") return acct;
  }
  return null;
}

function enumerateBaseUrls(prefix: string): string[] {
  const service = prefix.split("/").filter(Boolean)[0];
  const guesses = new Set<string>();
  if (service) {
    guesses.add(`https://${service}.googleapis.com`);
  }
  guesses.add("https://www.googleapis.com");
  guesses.add("https://api.example.com");
  return [...guesses];
}
