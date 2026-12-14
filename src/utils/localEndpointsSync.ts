import { withHttpsScheme } from "./urlUtils";

type ConfigureLocalEndpoints = (urls: string[]) => Promise<unknown>;

let lastConfigureFn: ConfigureLocalEndpoints | undefined;
let lastPublishedKey: string | null = null;
let syncQueue: Promise<void> = Promise.resolve();
let pendingSync = false;
let readConfiguredUrls: (() => string[]) | null = null;

export function normalizeConfiguredEndpointUrls(values: Iterable<unknown>): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const normalized = withHttpsScheme(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    urls.push(normalized);
  }
  return urls;
}

function getConfigureFn(): ConfigureLocalEndpoints | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.electronAPI as unknown as
      | { configureLocalEndpoints?: ConfigureLocalEndpoints }
      | undefined
  )?.configureLocalEndpoints;
}

export function registerConfiguredEndpointSource(reader: () => string[]): void {
  readConfiguredUrls = reader;
}

export function publishConfiguredLocalEndpoints(
  urls?: Iterable<unknown>,
  { force = false }: { force?: boolean } = {}
): Promise<void> | null {
  const configure = getConfigureFn();
  if (!configure) return null;
  const raw = urls ?? readConfiguredUrls?.();
  if (!raw) return pendingSync ? syncQueue : null;
  const normalized = normalizeConfiguredEndpointUrls(raw);
  const key = JSON.stringify(normalized);
  if (!force && configure === lastConfigureFn && key === lastPublishedKey) {
    return pendingSync ? syncQueue : null;
  }
  lastConfigureFn = configure;
  lastPublishedKey = key;
  pendingSync = true;
  const next = syncQueue
    .catch(() => {})
    .then(() => configure(normalized))
    .then(
      () => {},
      () => {}
    );
  syncQueue = next;
  void next.finally(() => {
    if (syncQueue === next) {
      pendingSync = false;
    }
  });
  return next;
}

export function waitForConfiguredLocalEndpoints(): Promise<void> | null {
  const configure = getConfigureFn();
  if (!configure) return null;
  if (readConfiguredUrls) {
    return publishConfiguredLocalEndpoints(readConfiguredUrls());
  }
  return pendingSync ? syncQueue : null;
}
