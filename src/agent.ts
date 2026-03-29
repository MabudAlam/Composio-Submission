import { Composio } from "@composio/core";
import type { EndpointProfile, EndpointResultEntry, EndpointVerdict, ValidationDigest } from "./types";
import { primeLogFile, spawnLogger } from "./lib/logger";
import { ResourceCache, extractCollectionPath, pickProviderEndpoint } from "./lib/resourceStore";
import { draftBodies, createQueryParams } from "./lib/requestBuilder";
import { discoverRouteTable, resolveEndpoint, type RouteBinding } from "./lib/routing";
import { dispatchWithRetries } from "./lib/http";
import {
  translateOutcome,
  isCallerIssue,
  looksStructuredError,
  scrubPayload,
  composeSummary,
  type HttpObservation,
} from "./lib/classifier";
import { DEPENDENCY_CACHE_WAIT_MS } from "./constants";
import type { PendingSignal } from "./interfaces/pendingSignal";
import type { EndpointAgentContext } from "./interfaces/endpointAgentContext";

function spawnDeferredSignal(): PendingSignal {
  let resolver!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolver = resolve;
  });
  return { promise, resolve: resolver };
}

export async function runAgent(params: {
  composio: Composio;
  connectedAccountId: string;
  endpoints: EndpointProfile[];
}): Promise<ValidationDigest> {
  const { composio, connectedAccountId, endpoints } = params;

  primeLogFile();
  const orchestratorLog = spawnLogger("orchestrator");

  orchestratorLog.info("startup", `Preparing ${endpoints.length} endpoint agents`);
  console.log(`\n[orchestrator] Preparing ${endpoints.length} endpoints...`);
  console.log("[orchestrator] Discovering routing configuration...");

  const routingDirectory = await discoverRouteTable(composio, endpoints, orchestratorLog);
  console.log(
    `[orchestrator] Routing discovery complete for ${routingDirectory.size || 0} prefixes.`
  );
  const resourceCache = new ResourceCache();
  const gateSignals = new Map<string, PendingSignal>();

  for (const endpoint of endpoints) {
    if (endpoint.parameters.path.length === 0 && !gateSignals.has(endpoint.path)) {
      gateSignals.set(endpoint.path, spawnDeferredSignal());
    }
  }

  console.log("[orchestrator] Launching endpoint agents...\n");

  const agentReports = await Promise.all(
    endpoints.map((endpoint) =>
      driveEndpointAgent({
        composio,
        endpoint,
        allEndpoints: endpoints,
        routing: routingDirectory,
        defaultAccountId: connectedAccountId,
        cache: resourceCache,
        signals: gateSignals,
      })
    )
  );

  console.log("\n[orchestrator] All agents complete. Aggregating results...\n");

  const toolOrder = endpoints.map((ep) => ep.tool_slug);
  agentReports.sort((a, b) => toolOrder.indexOf(a.tool_slug) - toolOrder.indexOf(b.tool_slug));

  const aggregateScopes = new Set<string>();
  for (const report of agentReports) {
    if (report.status === "valid" || report.status === "insufficient_scopes") {
      report.required_scopes.forEach((scope) => aggregateScopes.add(scope));
    }
  }
  const flattenedScopes = [...aggregateScopes];
  agentReports.forEach((report) => {
    report.available_scopes = flattenedScopes;
  });

  const summaryTally = {
    valid: agentReports.filter((r) => r.status === "valid").length,
    invalid_endpoint: agentReports.filter((r) => r.status === "invalid_endpoint").length,
    insufficient_scopes: agentReports.filter((r) => r.status === "insufficient_scopes").length,
    error: agentReports.filter((r) => r.status === "error").length,
  };

  return {
    timestamp: new Date().toISOString(),
    total_endpoints: endpoints.length,
    results: agentReports,
    summary: summaryTally,
  };
}

async function driveEndpointAgent(ctx: EndpointAgentContext): Promise<EndpointResultEntry> {
  const { composio, endpoint, allEndpoints, routing, defaultAccountId, cache, signals } = ctx;
  const log = spawnLogger(endpoint.tool_slug);
  log.info("start", `Exercising ${endpoint.method} ${endpoint.path}`);

  let materializedPath = endpoint.path;
  let dependencyBlocked = false;
  let placeholderInjected = false;

  for (const param of endpoint.parameters.path) {
    const basePath = extractCollectionPath(endpoint.path);
    if (basePath) {
      const signal = signals.get(basePath);
      if (signal) {
        log.debug("dependency", `Waiting for provider ${basePath}`);
        await signal.promise;
      }
    }

    if (!cache.tracksCollection(endpoint.path)) {
      const provider = pickProviderEndpoint(endpoint.path, allEndpoints);
      if (provider) {
        const providerRoute = resolveEndpoint(provider.path, routing, defaultAccountId);
        const providerQuery = createQueryParams(provider.parameters.query);
        const providerResult = await dispatchWithRetries(
          composio,
          providerRoute.accountId,
          providerRoute.endpoint,
          provider.method,
          providerQuery,
          undefined,
          log
        );
        if (providerResult.status >= 200 && providerResult.status < 300 && providerResult.data) {
          cache.capturePayload(provider.path, providerResult.data, log);
        } else if (providerResult.status === 401 || providerResult.status === 403) {
          dependencyBlocked = true;
        }
      }
    }

    let resolvedValue = cache.withdraw(endpoint.path, param.name, endpoint.method === "DELETE", log);

    if (!resolvedValue && basePath) {
      const peerProviders = allEndpoints.filter(
        (ep) => ep.path === basePath && ep.parameters.path.length === 0
      );
      if (peerProviders.length > 0) {
        log.debug(
          "dependency",
          `Cache empty after waiting for provider. Giving ${peerProviders.length} peer endpoint(s) more time.`
        );
        await waitFor(DEPENDENCY_CACHE_WAIT_MS);
        resolvedValue = cache.withdraw(
          endpoint.path,
          param.name,
          endpoint.method === "DELETE",
          log
        );
      }
    }

    if (!resolvedValue) {
      placeholderInjected = true;
      log.warn("dependency", `Falling back to placeholder for {${param.name}}`);
      resolvedValue = `placeholder-${param.name}`;
    } else {
      log.info("dependency", `Resolved {${param.name}} -> ${resolvedValue}`);
    }

    materializedPath = materializedPath.replace(`{${param.name}}`, resolvedValue);
  }

  if (dependencyBlocked && endpoint.parameters.path.length > 0 && placeholderInjected) {
    return fabricateBlockedReport(endpoint);
  }

  const { endpoint: routedEndpoint, accountId } = resolveEndpoint(materializedPath, routing, defaultAccountId);
  const queryParams = createQueryParams(endpoint.parameters.query);

  let callOutcome: HttpObservation = { status: 0, error: "Not executed" };
  let finalVerdict: EndpointVerdict = "error";

  if (endpoint.parameters.body?.fields?.length) {
    const attempts = draftBodies(endpoint.parameters.body.fields);
    if (attempts.length === 0) {
      attempts.push({ label: "empty", body: {} });
    }
    for (const attempt of attempts) {
      log.info("body", `Trying body variation ${attempt.label}`);
      callOutcome = await dispatchWithRetries(
        composio,
        accountId,
        routedEndpoint,
        endpoint.method,
        queryParams,
        attempt.body,
        log
      );
      finalVerdict = translateOutcome(callOutcome);
      if (finalVerdict === "valid" || finalVerdict === "invalid_endpoint" || finalVerdict === "insufficient_scopes") {
        break;
      }
      if (!isCallerIssue(callOutcome)) {
        break;
      }
    }
  } else {
    callOutcome = await dispatchWithRetries(
      composio,
      accountId,
      routedEndpoint,
      endpoint.method,
      queryParams,
      undefined,
      log
    );
    finalVerdict = translateOutcome(callOutcome);
  }

  if (callOutcome.status >= 200 && callOutcome.status < 300 && callOutcome.data) {
    cache.capturePayload(endpoint.path, callOutcome.data, log);
  }

  if (finalVerdict === "invalid_endpoint" && placeholderInjected && looksStructuredError(callOutcome.data)) {
    finalVerdict = "error";
  }

  log.info("result", `HTTP ${callOutcome.status} classified as ${finalVerdict}`);
  console.log(
    `[agent:${endpoint.tool_slug}] ${endpoint.method} ${endpoint.path} → ${finalVerdict.toUpperCase()} (${callOutcome.status ?? "n/a"})`
  );

  const report: EndpointResultEntry = {
    tool_slug: endpoint.tool_slug,
    method: endpoint.method,
    path: endpoint.path,
    status: finalVerdict,
    http_status_code: callOutcome.status || null,
    response_summary: composeSummary(
      endpoint.method,
      endpoint.path,
      finalVerdict,
      callOutcome.status || null,
      callOutcome,
      endpoint.required_scopes
    ),
    response_body: scrubPayload(callOutcome.data ?? callOutcome.error ?? null),
    required_scopes: endpoint.required_scopes,
    available_scopes: [],
  };

  const signal = signals.get(endpoint.path);
  if (signal) signal.resolve();

  return report;
}

function fabricateBlockedReport(endpoint: EndpointProfile): EndpointResultEntry {
  return {
    tool_slug: endpoint.tool_slug,
    method: endpoint.method,
    path: endpoint.path,
    status: "insufficient_scopes",
    http_status_code: 403,
    response_summary: `Could not call ${endpoint.path} — dependency endpoint requires additional scopes`,
    response_body: null,
    required_scopes: endpoint.required_scopes,
    available_scopes: [],
  };
}

function waitFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
