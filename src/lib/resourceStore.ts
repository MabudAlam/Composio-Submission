import type { EndpointProfile } from "../types";
import type { StructuredLogSink } from "./logger";
import type { CacheBucket } from "../interfaces/cacheBucket";
import { RESOURCE_CACHE_LIMIT } from "../constants";

export type StoredResource = Record<string, unknown>;

export class ResourceCache {
  private buckets = new Map<string, CacheBucket>();

  capturePayload(path: string, payload: unknown, log?: StructuredLogSink): void {
    const resources = parseResourcePayload(payload);
    if (resources.length === 0) return;
    const bucket = this.buckets.get(path) || { path, resources: [], used: new Set() };
    bucket.resources.push(...resources.slice(0, RESOURCE_CACHE_LIMIT));
    this.buckets.set(path, bucket);
    log?.debug("cache", `Captured ${resources.length} resources for ${path}`);
  }

  withdraw(fullPath: string, param: string, preferUnused: boolean, log?: StructuredLogSink): string | null {
    const collectionPath = extractCollectionPath(fullPath) ?? fullPath;
    const matches = [...this.buckets.values()].filter((bucket) => {
      const normalized = extractCollectionPath(bucket.path) ?? bucket.path;
      return normalized === collectionPath || bucket.path === collectionPath;
    });

    if (matches.length === 0) {
      log?.debug("cache", `No cached providers found for ${collectionPath}`);
    }

    for (const bucket of matches) {
      if (bucket.resources.length === 0) continue;
      const used = bucket.used;
      let idx = 0;
      if (preferUnused) {
        const candidates = bucket.resources.map((_, i) => i).reverse();
        const available = candidates.find((i) => !used.has(i));
        if (available != null) idx = available;
      }
      used.add(idx);
      const resource = bucket.resources[idx];
      const value =
        resource[param] ??
        resource["id"] ??
        resource["uuid"] ??
        resource["uid"] ??
        resource["key"] ??
        resource["slug"];
      if (value != null) return String(value);
    }
    log?.warn("cache", `Unable to resolve ${param} for ${collectionPath}`);
    return null;
  }

  tracksCollection(fullPath: string): boolean {
    const collectionPath = extractCollectionPath(fullPath) ?? fullPath;
    return [...this.buckets.keys()].some((path) => {
      const normalized = extractCollectionPath(path) ?? path;
      return normalized === collectionPath || path === collectionPath;
    });
  }
}

export function extractCollectionPath(path: string): string | null {
  const idx = path.indexOf("{");
  if (idx === -1) return null;
  return path.substring(0, idx).replace(/\/$/, "") || null;
}

export function pickProviderEndpoint(path: string, endpoints: EndpointProfile[]): EndpointProfile | null {
  const basePath = extractCollectionPath(path);
  if (!basePath) return null;
  const best = endpoints.find((ep) => ep.path === basePath && ep.method === "GET" && ep.parameters.path.length === 0);
  if (best) return best;
  return endpoints.find((ep) => ep.path === basePath && ep.parameters.path.length === 0) ?? null;
}

function parseResourcePayload(payload: unknown): StoredResource[] {
  if (!payload) return [];
  if (Array.isArray(payload)) {
    return payload.filter(looksLikeRecord);
  }

  if (looksLikeRecord(payload)) {
    const arrays = Object.entries(payload)
      .filter(([, value]) => Array.isArray(value))
      .map(([key, value]) => ({ key, value: value as unknown[] }));

    arrays.sort((a, b) => rankResourceList(b.key, b.value) - rankResourceList(a.key, a.value));

    for (const candidate of arrays) {
      const filtered = (candidate.value as unknown[]).filter(looksLikeRecord);
      if (filtered.length === 0) continue;
      if (!filtered.some(hasIdentifier)) continue;
      return filtered as StoredResource[];
    }

    if (hasIdentifier(payload)) return [payload];
  }

  return [];
}

function rankResourceList(key: string, value: unknown[]): number {
  let score = 0;
  if (["items", "messages", "events", "threads", "data", "results", "labels", "calendars"].includes(key)) {
    score += 5;
  }
  if (value.some((item) => looksLikeRecord(item) && (item as Record<string, unknown>).id != null)) {
    score += 5;
  }
  score += Math.min(value.length, 5);
  return score;
}

function looksLikeRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function hasIdentifier(obj: Record<string, unknown>): boolean {
  return obj.id != null || obj.uid != null || obj.uuid != null || obj.key != null || obj.slug != null;
}
