export interface CacheBucket<TEntry = Record<string, unknown>> {
  path: string;
  resources: TEntry[];
  used: Set<number>;
}
