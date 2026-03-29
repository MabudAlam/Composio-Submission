import { Composio } from "@composio/core";
import type { EndpointProfile } from "../types";
import type { RouteBinding } from "../lib/routing";
import type { ResourceCache } from "../lib/resourceStore";
import type { PendingSignal } from "./pendingSignal";

export interface EndpointAgentContext {
  composio: Composio;
  endpoint: EndpointProfile;
  allEndpoints: EndpointProfile[];
  routing: Map<string, RouteBinding>;
  defaultAccountId: string;
  cache: ResourceCache;
  signals: Map<string, PendingSignal>;
}
