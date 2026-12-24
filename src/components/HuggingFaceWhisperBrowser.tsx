import HubModelRemoveButton from "./HubModelRemoveButton";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Badge } from "./ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./ui/dialog";
import { ArrowLeft, Check, Download, ExternalLink, Loader2, Search, X } from "./icons";
import { cn } from "./lib/utils";
import { LOCAL_MODELS_CHANGED_EVENT } from "../hooks/useModelDownload";
import { IMPORTED_LOCAL_PROVIDER_ID, isImportedLocalModelId } from "../models/importedLocalModel";
import { WHISPER_MODEL_INFO } from "../models/ModelRegistry";
import { LOCAL_MODEL_REFUSAL_MESSAGE_KEYS } from "../stores/policyRules";
import { openExternalLink } from "../utils/externalLinks";

export type HuggingFaceModelKind = "whisper" | "translation" | "language" | "voice";
export type HuggingFaceModelSort =
  "trending" | "likes" | "popular" | "created" | "recent" | "largest" | "smallest";
/** Parameter-count buckets: small < 3B, medium 3–8B, large > 8B. */
export type HuggingFaceModelParameters = "any" | "small" | "medium" | "large";

export const DEFAULT_HUGGING_FACE_SORT: HuggingFaceModelSort = "trending";

const SORTS_BY_KIND: Record<HuggingFaceModelKind, HuggingFaceModelSort[]> = {
  whisper: ["trending", "likes", "popular", "created", "recent"],
  // Parameter counts are only published for LLM-style repos, so size sorting stays here.
  translation: ["trending", "likes", "popular", "created", "recent", "largest", "smallest"],
  language: ["trending", "likes", "popular", "created", "recent", "largest", "smallest"],
  voice: ["trending", "likes", "popular", "created", "recent"],
};

const PARAMETER_BUCKETS: HuggingFaceModelParameters[] = ["any", "small", "medium", "large"];

/** Categories whose results are GGUF text models, with parameter counts to sort and filter on. */
const hasParameters = (kind: HuggingFaceModelKind) => kind === "translation" || kind === "language";

/** Files the main process said can be installed (or already are) for this category. */
function compatibleFiles(listing: HuggingFaceModelFilesResult | null | undefined) {
  return (listing?.files ?? []).filter((file) => file.downloadable || file.installed);
}

// Reconcile cached Hub pages locally without repeating searches or losing pagination.
async function installedSlots(kind: HuggingFaceModelKind): Promise<Set<string> | null> {
  const api = window.electronAPI;
  if (kind === "whisper") {
    const result = await api?.listWhisperModels?.();
    if (!result?.success) return null;
    return new Set(result.models.filter((model) => model.downloaded).map((model) => model.model));
  }
  if (kind === "language") {
    const models = await api?.modelGetAll?.();
    if (!Array.isArray(models)) return null;
    return new Set(
      models
        .filter((model) => model.isDownloaded && isImportedLocalModelId(model.id))
        .map((model) => model.id.slice(IMPORTED_LOCAL_PROVIDER_ID.length + 1))
    );
  }
  const result = await api?.accessibilityAction?.("models");
  if (!result || result.error) return null;
  const inventory = result.data as
    Record<string, { installed: boolean; id: string; fileIdentity?: string }[]> | undefined;
  const models = inventory?.[kind === "voice" ? "voices" : "translation"];
  if (!Array.isArray(models)) return null;
  const slots = new Set<string>();
  for (const model of models) {
    if (!model.installed) continue;
    slots.add(model.id);
    if (model.fileIdentity) slots.add(`${model.id}:${model.fileIdentity}`);
  }
  return slots;
}

function parameterBucket(count: number | null | undefined): HuggingFaceModelParameters | null {
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return null;
  if (count < 3e9) return "small";
  if (count <= 8e9) return "medium";
  return "large";
}

function formatParameters(count: number | null | undefined): string | null {
  if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) return null;
  if (count >= 1e9) return `${(count / 1e9).toFixed(count >= 1e10 ? 0 : 1).replace(/\.0$/, "")}B`;
  return `${Math.round(count / 1e6)}M`;
}

// The backend already sorts and filters; this keeps the returned page consistent with the
// chosen size order/filter even when it could only rank what the Hub returned.
function arrangeRepos(
  repos: HuggingFaceModelRepo[],
  sort: HuggingFaceModelSort,
  parameters: HuggingFaceModelParameters
): HuggingFaceModelRepo[] {
  let list = repos;
  if (parameters !== "any")
    list = list.filter((repo) => parameterBucket(repo.parameters) === parameters);
  if (sort === "largest" || sort === "smallest") {
    const sign = sort === "largest" ? -1 : 1;
    list = [...list].sort((a, b) => {
      const pa =
        typeof a.parameters === "number" && Number.isFinite(a.parameters) && a.parameters > 0
          ? a.parameters
          : null;
      const pb =
        typeof b.parameters === "number" && Number.isFinite(b.parameters) && b.parameters > 0
          ? b.parameters
          : null;
      if (pa === pb) return 0;
      if (pa === null) return 1;
      if (pb === null) return -1;
      return sign * (pa - pb);
    });
  }
  return list;
}

// Shapes of the agreed main-process bridge. Kept local so this component does not depend on
// which branch lands the typings in types/electron.ts; every field beyond the contract is optional.
export interface HuggingFaceModelRepo {
  id: string;
  downloads?: number | null;
  likes?: number | null;
  gated?: boolean;
  trusted?: boolean;
  url?: string | null;
  createdAt?: string | null;
  lastModified?: string | null;
  /** Total parameter count when the Hub publishes it (safetensors/GGUF metadata). */
  parameters?: number | null;
  languages?: string[] | null;
  /**
   * Files the main process already checked for this result. When present, the repository is
   * hidden unless it holds a compatible file, and opening it reuses this instead of listing again.
   */
  listing?: HuggingFaceModelFilesResult | null;
}

export interface HuggingFaceModelSearchResult {
  success: boolean;
  repos?: HuggingFaceModelRepo[];
  /** Set when the query was a link the backend resolved to one repository. */
  repo?: string;
  /** Optional revision from a pasted link (e.g. "main", commit SHA, or tag). */
  revision?: string;
  /** Optional file inside `repo` the link pointed at; highlighted in the listing. */
  path?: string;
  /**
   * false when sorting/filtering could only be applied to the repositories the Hub returned
   * (e.g. size order or parameter filter on a capped page), so the UI can say so.
   */
  exhaustive?: boolean;
  /** Opaque cursor returned by the main process when another page can be fetched. */
  nextCursor?: string;
  code?: string;
  error?: string;
}

export interface HuggingFaceModelFile {
  path: string;
  downloadable: boolean;
  installed: boolean;
  slot?: string | null;
  /** After removing a verified legacy translator, its old name may belong to another import. */
  downloadSlot?: string;
  legacyIdentity?: string;
  reason?: string | null;
  sizeBytes?: number | null;
  language?: string | null;
  /** null uses the built-in pin for a curated voice. */
  revision?: string | null;
}

export interface HuggingFaceModelFilesResult {
  success: boolean;
  repo?: string;
  files?: HuggingFaceModelFile[];
  url?: string | null;
  revision?: string;
  trusted?: boolean;
  ggufCount?: number;
  code?: string;
  error?: string;
}

export interface HuggingFaceModelDownloadResult {
  success: boolean;
  model?: string;
  fileName?: string;
  source?: { repo: string; revision: string; path: string };
  code?: string;
  reason?: string;
  error?: string;
}

export interface HuggingFaceDownloadJob {
  kind: HuggingFaceModelKind;
  repo: string;
  path: string;
  revision?: string;
  percentage: number | null;
}

export interface HuggingFaceDownloadState {
  kind: HuggingFaceModelKind;
  job: HuggingFaceDownloadJob | null;
  finished?: {
    job: HuggingFaceDownloadJob;
    result: HuggingFaceModelDownloadResult;
  };
}

export interface HuggingFaceModelBridge {
  searchHuggingFaceModels?: (
    kind: HuggingFaceModelKind,
    query: string,
    sort: HuggingFaceModelSort,
    parameters?: HuggingFaceModelParameters,
    cursor?: string
  ) => Promise<HuggingFaceModelSearchResult>;
  listHuggingFaceModelFiles?: (
    kind: HuggingFaceModelKind,
    repo: string,
    revision?: string,
    path?: string
  ) => Promise<HuggingFaceModelFilesResult>;
  downloadHuggingFaceModelFile?: (
    kind: HuggingFaceModelKind,
    request: { repo: string; path: string; revision?: string }
  ) => Promise<HuggingFaceModelDownloadResult>;
  getHuggingFaceDownload?: (kind: HuggingFaceModelKind) => Promise<HuggingFaceDownloadJob | null>;
  onHuggingFaceDownloadState?: (
    callback: (event: unknown, state: HuggingFaceDownloadState) => void
  ) => () => void;
  // Whisper-only legacy bridge, still used when the generic one is absent.
  searchHuggingFaceWhisper?: (query?: string) => Promise<HuggingFaceModelSearchResult>;
  listHuggingFaceWhisperFiles?: (repo: string) => Promise<HuggingFaceModelFilesResult>;
  downloadHuggingFaceWhisperFile?: (request: {
    repo: string;
    path: string;
    revision?: string;
  }) => Promise<HuggingFaceModelDownloadResult>;
  onWhisperDownloadProgress?: (
    callback: (event: unknown, data: { type?: string; percentage?: number }) => void
  ) => () => void;
  cancelWhisperDownload?: () => Promise<unknown>;
}

interface ResolvedBridge {
  isLegacy: boolean;
  search: (
    query: string,
    sort: HuggingFaceModelSort,
    parameters: HuggingFaceModelParameters,
    cursor?: string
  ) => Promise<HuggingFaceModelSearchResult>;
  list: (repo: string, revision?: string, path?: string) => Promise<HuggingFaceModelFilesResult>;
  download: (request: {
    repo: string;
    path: string;
    revision?: string;
  }) => Promise<HuggingFaceModelDownloadResult>;
}

function resolveBridge(
  api: HuggingFaceModelBridge | undefined,
  kind: HuggingFaceModelKind
): ResolvedBridge | null {
  if (!api) return null;
  const { searchHuggingFaceModels, listHuggingFaceModelFiles, downloadHuggingFaceModelFile } = api;
  if (searchHuggingFaceModels && listHuggingFaceModelFiles && downloadHuggingFaceModelFile) {
    return {
      isLegacy: false,
      search: (query, sort, parameters, cursor) => {
        const hasCursor = typeof cursor === "string" && cursor.length > 0;
        if (hasParameters(kind)) {
          return hasCursor
            ? searchHuggingFaceModels(kind, query, sort, parameters, cursor)
            : searchHuggingFaceModels(kind, query, sort, parameters);
        }
        return hasCursor
          ? searchHuggingFaceModels(kind, query, sort, undefined, cursor)
          : searchHuggingFaceModels(kind, query, sort);
      },
      // The requested file of a pasted link rides along so the main process can check that file.
      list: (repo, revision, path) =>
        path
          ? listHuggingFaceModelFiles(kind, repo, revision, path)
          : revision
            ? listHuggingFaceModelFiles(kind, repo, revision)
            : listHuggingFaceModelFiles(kind, repo),
      download: (request) => downloadHuggingFaceModelFile(kind, request),
    };
  }
  const { searchHuggingFaceWhisper, listHuggingFaceWhisperFiles, downloadHuggingFaceWhisperFile } =
    api;
  if (
    kind === "whisper" &&
    searchHuggingFaceWhisper &&
    listHuggingFaceWhisperFiles &&
    downloadHuggingFaceWhisperFile
  ) {
    return {
      isLegacy: true,
      search: (query) => searchHuggingFaceWhisper(query),
      list: (repo) => listHuggingFaceWhisperFiles(repo),
      download: (request) => downloadHuggingFaceWhisperFile(request),
    };
  }
  return null;
}

function fillMissing<T extends object>(primary: T, fallback: T): T {
  const out: Record<string, unknown> = { ...(primary as Record<string, unknown>) };
  for (const [key, value] of Object.entries(fallback)) {
    if (out[key] === undefined && value !== undefined) {
      out[key] = value;
    }
  }
  return out as T;
}

function mergeFiles(
  existing: HuggingFaceModelFile[] | undefined,
  incoming: HuggingFaceModelFile[] | undefined
): HuggingFaceModelFile[] {
  const merged: HuggingFaceModelFile[] = [];
  const indexByPath = new Map<string, number>();
  for (const file of [...(existing ?? []), ...(incoming ?? [])]) {
    const idx = indexByPath.get(file.path);
    if (idx === undefined) {
      indexByPath.set(file.path, merged.length);
      merged.push(file);
    } else {
      const prev = merged[idx];
      merged[idx] = {
        ...fillMissing(prev, file),
        installed: Boolean(prev.installed || file.installed),
        downloadable: Boolean(prev.downloadable || file.downloadable),
      };
    }
  }
  return merged;
}

function mergeListings(
  existing: HuggingFaceModelFilesResult | null | undefined,
  incoming: HuggingFaceModelFilesResult | null | undefined
): HuggingFaceModelFilesResult | null {
  if (!existing) return incoming ?? null;
  if (!incoming) return existing;
  if (!existing.success) return incoming.success ? incoming : existing;
  if (!incoming.success) return existing;
  return {
    ...fillMissing(existing, incoming),
    files: mergeFiles(existing.files, incoming.files),
  };
}

function mergeRepo(
  existing: HuggingFaceModelRepo,
  incoming: HuggingFaceModelRepo
): HuggingFaceModelRepo {
  const merged = fillMissing(existing, incoming);
  if (Array.isArray(existing.languages) && Array.isArray(incoming.languages)) {
    merged.languages = [...new Set([...existing.languages, ...incoming.languages])];
  }
  if (existing.listing || incoming.listing) {
    merged.listing = mergeListings(existing.listing, incoming.listing);
  }
  return merged;
}

function mergeRepos(
  existing: HuggingFaceModelRepo[],
  incoming: HuggingFaceModelRepo[]
): HuggingFaceModelRepo[] {
  const merged: HuggingFaceModelRepo[] = [];
  const indexById = new Map<string, number>();
  for (const repo of [...existing, ...incoming]) {
    const idx = indexById.get(repo.id);
    if (idx === undefined) {
      indexById.set(repo.id, merged.length);
      merged.push(repo);
    } else {
      merged[idx] = mergeRepo(merged[idx], repo);
    }
  }
  return merged;
}

function clampPercentage(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function normalizeDownloadJob(
  kind: HuggingFaceModelKind,
  job: HuggingFaceDownloadJob
): HuggingFaceDownloadJob {
  return {
    kind: job.kind ?? kind,
    repo: job.repo,
    path: job.path,
    ...(job.revision !== undefined ? { revision: job.revision } : {}),
    percentage: clampPercentage(job.percentage),
  };
}

function isSameDownloadJob(
  a: { kind: HuggingFaceModelKind; repo: string; path: string; revision?: string },
  b: { kind?: HuggingFaceModelKind; repo: string; path: string; revision?: string }
): boolean {
  if (b.kind && a.kind !== b.kind) return false;
  if (a.repo !== b.repo || a.path !== b.path) return false;
  if (a.revision !== undefined && b.revision !== undefined && a.revision !== b.revision) {
    return false;
  }
  return true;
}

function formatFileName(filePath: string): string {
  const parts = filePath.split("/");
  return parts[parts.length - 1] || filePath;
}

export interface HuggingFaceWhisperBrowserProps {
  /** Which local model category to browse. Defaults to Whisper speech recognition. */
  kind?: HuggingFaceModelKind;
  /** Called after a file is installed. Selection is never changed here. */
  onInstalled?: (modelId: string) => void;
  className?: string;
  /** Prefix for data-testid values, so two mounted browsers stay distinguishable. */
  testIdPrefix?: string;
}

function voiceModelLabel(filePath: string): string {
  const name =
    filePath
      .split("/")
      .pop()
      ?.replace(/\.onnx$/i, "") ?? filePath;
  const match = /^[a-z]{2,3}_[a-z]{2}-(.+)-(?:x_low|low|medium|high)$/i.exec(name);
  if (!match) return name;
  return match[1].replace(/[_-]/g, " ").replace(/^./, (letter) => letter.toLocaleUpperCase());
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

const compactNumber = (() => {
  try {
    return new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
  } catch {
    return null;
  }
})();

function formatCount(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return compactNumber ? compactNumber.format(value) : String(value);
}

function formatDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return date.toLocaleDateString(undefined, { dateStyle: "medium" });
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

function isOfficialHubUrl(url: string | null | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      (parsed.hostname === "huggingface.co" || parsed.hostname === "www.huggingface.co")
    );
  } catch {
    return false;
  }
}

function formatRevision(revision: string): string {
  return /^[a-f0-9]{40}$/i.test(revision) ? revision.slice(0, 7) : revision;
}

function LanguageBadges({ languages }: { languages: (string | null | undefined)[] }) {
  const codes = [...new Set(languages.filter((code): code is string => !!code))];
  if (codes.length === 0) return null;
  const shown = codes.slice(0, 3);
  return (
    <>
      {shown.map((code) => (
        <Badge key={code} variant="outline" className="px-1.5 py-0 text-[10px] uppercase">
          {code}
        </Badge>
      ))}
      {codes.length > shown.length && (
        <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
          +{codes.length - shown.length}
        </Badge>
      )}
    </>
  );
}

function DownloadProgressBanner({
  job,
  ariaLabel,
  downloadingLabel,
  onCancel,
  cancelLabel,
  testId,
  cancelTestId,
  className,
}: {
  job: HuggingFaceDownloadJob;
  ariaLabel: string;
  downloadingLabel: string;
  onCancel?: () => void;
  cancelLabel?: string;
  testId: string;
  cancelTestId?: string;
  className?: string;
}) {
  const pct = clampPercentage(job.percentage);
  const fileName = formatFileName(job.path);
  return (
    <div data-testid={testId} className={cn("space-y-1.5", className)}>
      <div className="flex items-center gap-2 text-xs">
        <Loader2 size={12} className="shrink-0 animate-spin text-primary" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-foreground" title={`${job.repo}/${job.path}`}>
          <span className="font-mono">{fileName}</span>
          <span className="ms-1.5 text-muted-foreground">{job.repo}</span>
        </span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {pct !== null ? `${pct}%` : downloadingLabel}
        </span>
        {onCancel && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-6 px-1.5"
            data-testid={cancelTestId}
            aria-label={cancelLabel}
            onClick={onCancel}
          >
            <X size={12} />
          </Button>
        )}
      </div>
      <div
        role="progressbar"
        aria-label={ariaLabel}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? undefined}
        aria-valuetext={pct !== null ? `${pct}%` : downloadingLabel}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted/60 dark:bg-muted/30"
      >
        {pct === null ? (
          <div className="h-full w-1/3 rounded-full bg-primary animate-[indeterminate_1.5s_ease-in-out_infinite]" />
        ) : (
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out"
            style={{ width: `${pct}%` }}
          />
        )}
      </div>
    </div>
  );
}

type Message = { kind: "error" | "success"; text: string; slot?: string };

/** Where a download comes from: a listing's repository, pinned to its revision when known. */
type DownloadSource = { repo: string; revision?: string };

interface SearchCriteria {
  query: string;
  sort: HuggingFaceModelSort;
  parameters: HuggingFaceModelParameters;
}

interface LocalDownloadTracker {
  id: number;
  kind: HuggingFaceModelKind;
  repo: string;
  path: string;
  revision?: string;
  handled: boolean;
}

interface HandledDownloadKey {
  kind: HuggingFaceModelKind;
  repo: string;
  path: string;
  revision?: string;
}

interface PendingPaginationFocus {
  prevVisibleRepoIds: Set<string>;
  prevVisibleFilePaths: Set<string>;
}

// In-app Hugging Face browser for local models. The Hub is read anonymously by the main process,
// which also decides what can be installed and where it goes; this view only presents results.
export default function HuggingFaceWhisperBrowser({
  kind = "whisper",
  onInstalled,
  className,
  testIdPrefix,
}: HuggingFaceWhisperBrowserProps) {
  const { t } = useTranslation();
  const prefix = testIdPrefix ?? `hf-${kind}`;
  const api =
    typeof window !== "undefined"
      ? (window.electronAPI as unknown as HuggingFaceModelBridge | undefined)
      : undefined;
  const bridge = useMemo(() => resolveBridge(api, kind), [api, kind]);
  const hasDownloadStateChannel = Boolean(
    bridge && !bridge.isLegacy && typeof api?.onHuggingFaceDownloadState === "function"
  );
  const isWhisper = kind === "whisper";
  // Installed speech and language models are listed by pickers that refresh on this event.
  const announcesModels = kind === "whisper" || kind === "language";

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const sortChoices = SORTS_BY_KIND[kind];
  const supportsParameters = hasParameters(kind);
  const [sort, setSort] = useState<HuggingFaceModelSort>(DEFAULT_HUGGING_FACE_SORT);
  const [parameters, setParameters] = useState<HuggingFaceModelParameters>("any");
  const [appliedSearch, setAppliedSearch] = useState<SearchCriteria | null>(null);
  const [exhaustive, setExhaustive] = useState(true);
  const [directResult, setDirectResult] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [repos, setRepos] = useState<HuggingFaceModelRepo[] | null>(null);
  const [listing, setListing] = useState<HuggingFaceModelFilesResult | null>(null);
  // true when the listing came preverified with a search result: only compatible files show.
  const [preverified, setPreverified] = useState(false);
  const [fileFilter, setFileFilter] = useState("");
  const [highlightPath, setHighlightPath] = useState<string | null>(null);
  const [busy, setBusy] = useState<"search" | "more" | "list" | null>(null);
  const [downloading, setDownloading] = useState<HuggingFaceDownloadJob | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const mounted = useRef(true);
  const requestId = useRef(0);
  const inventoryRequest = useRef(0);
  const loadedOnce = useRef(false);
  const prevKind = useRef(kind);
  const submittedSearchRef = useRef<SearchCriteria | null>(null);
  const inFlightMoreRef = useRef(false);
  const reposRef = useRef<HuggingFaceModelRepo[] | null>(null);
  const visibleReposRef = useRef<HuggingFaceModelRepo[] | null>(null);
  const visibleFilesRef = useRef<HuggingFaceModelFile[]>([]);
  const pendingPaginationFocusRef = useRef<PendingPaginationFocus | null>(null);
  const reposListRef = useRef<HTMLUListElement | null>(null);
  const filesListRef = useRef<HTMLUListElement | null>(null);
  const loadMoreButtonRef = useRef<HTMLButtonElement | null>(null);
  const downloadSeqRef = useRef(0);
  const activeLocalDownloadRef = useRef<LocalDownloadTracker | null>(null);
  const pendingBroadcastDedupRef = useRef<HandledDownloadKey | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevKind.current === kind) return;
    prevKind.current = kind;
    requestId.current += 1;
    loadedOnce.current = false;
    submittedSearchRef.current = null;
    inFlightMoreRef.current = false;
    pendingPaginationFocusRef.current = null;
    activeLocalDownloadRef.current = null;
    pendingBroadcastDedupRef.current = null;
    setQuery("");
    setSort(DEFAULT_HUGGING_FACE_SORT);
    setParameters("any");
    setAppliedSearch(null);
    setExhaustive(true);
    setDirectResult(false);
    setNextCursor(null);
    setRepos(null);
    setListing(null);
    setPreverified(false);
    setFileFilter("");
    setHighlightPath(null);
    setBusy(null);
    setDownloading(null);
    setMessage(null);
  }, [kind]);

  const reasonText = useCallback(
    (reason?: string | null): string => {
      switch (reason) {
        case null:
        case undefined:
        case "":
          return "";
        case "english-only":
          return t("transcription.huggingFace.reasons.englishOnly", {
            defaultValue: "English-only model (.en)",
          });
        case "quantization":
          return t("transcription.huggingFace.reasons.quantization", {
            defaultValue: "Unsupported quantization",
          });
        case "variant":
          return t("transcription.huggingFace.reasons.variant", {
            defaultValue: "Unsupported Whisper variant",
          });
        case "unverifiable":
          return t("transcription.huggingFace.reasons.unverifiable", {
            defaultValue: "Import this file locally; no checksum is available.",
          });
        case "untrusted":
          return t("transcription.huggingFace.reasons.untrusted", {
            defaultValue: "Download from the repository, then import this file locally.",
          });
        case "format":
          return t("transcription.huggingFace.reasons.format", {
            defaultValue: "Requires another engine",
          });
        case "split":
          return t("huggingFaceBrowser.reasons.split", {
            defaultValue: "Split into several files; only single-file models can be installed",
          });
        case "projector":
          return t("huggingFaceBrowser.reasons.projector", {
            defaultValue: "Vision projector, not a model on its own",
          });
        case "auxiliary":
          return t("huggingFaceBrowser.reasons.auxiliary", {
            defaultValue: "Helper file (adapter, draft or importance matrix), not a model",
          });
        case "architecture":
          return t("huggingFaceBrowser.reasons.architecture", {
            defaultValue: "Model architecture not supported by the local engine",
          });
        case "size":
          return t("huggingFaceBrowser.reasons.size", {
            defaultValue: "File size outside the supported range",
          });
        case "license":
          return t("huggingFaceBrowser.reasons.license", {
            defaultValue: "License does not allow installing it here",
          });
        default:
          return t("huggingFaceBrowser.reasons.unsupported", {
            defaultValue: "Not installable for this category",
          });
      }
    },
    [t]
  );

  const describeError = useCallback(
    (code?: string, reason?: string | null, fallback?: string) => {
      const policyKey = (LOCAL_MODEL_REFUSAL_MESSAGE_KEYS as Record<string, string>)[code ?? ""];
      if (policyKey) return t(policyKey);
      switch (code) {
        case "ALREADY_INSTALLED":
          return isWhisper
            ? t("transcription.huggingFace.errors.alreadyInstalled", {
                defaultValue: "This Whisper model is already installed.",
              })
            : t("huggingFaceBrowser.errors.alreadyInstalled", {
                defaultValue: "This model is already installed.",
              });
        case "DOWNLOAD_IN_PROGRESS":
        case "IMPORT_IN_PROGRESS":
          return t("transcription.whisperImport.errors.inProgress", {
            defaultValue: "An import or download for this model is already in progress.",
          });
        case "DOWNLOAD_CANCELLED":
          return t("transcription.huggingFace.errors.cancelled", {
            defaultValue: "Download cancelled.",
          });
        case "UNSUPPORTED_WHISPER_VARIANT":
        case "UNSUPPORTED_TRANSLATION_MODEL":
        case "UNSUPPORTED_VOICE":
        case "UNSUPPORTED_MODEL":
        case "INVALID_MODEL":
        case "INVALID_VOICE":
        case "SIZE_MISMATCH":
          return (
            reasonText(reason) ||
            (isWhisper
              ? t("transcription.huggingFace.errors.unsupported", {
                  defaultValue: "Choose a compatible whisper.cpp GGML (.bin) model.",
                })
              : t("huggingFaceBrowser.errors.unsupported", {
                  defaultValue: "This file is not a supported model for this category.",
                }))
          );
        case "UNTRUSTED_PUBLISHER":
          return reasonText("untrusted");
        case "UNVERIFIABLE":
          return reasonText("unverifiable");
        case "REPO_UNAVAILABLE":
          return t("transcription.huggingFace.errors.repoUnavailable", {
            defaultValue: "Choose a public repository that can be accessed without an account.",
          });
        case "INVALID_LINK":
          if (reason === "format") {
            return t("huggingFaceBrowser.errors.linkFormat", {
              extension: kind === "whisper" ? ".bin" : kind === "voice" ? ".onnx" : ".gguf",
              defaultValue: "Choose a compatible {{extension}} file for this category.",
            });
          }
          if (reason === "dataset" || reason === "space" || reason === "not_model") {
            return t("huggingFaceBrowser.errors.linkNotModel", {
              defaultValue: "This link does not point to a Hugging Face model.",
            });
          }
        // Other invalid URLs get the general link guidance below.
        case "INVALID_HUB_LINK":
        case "INVALID_QUERY":
        case "INVALID_REPO":
          return t("huggingFaceBrowser.errors.invalidLink", {
            defaultValue: "Paste a huggingface.co model link or search by name.",
          });
        case "NETWORK_POLICY":
          return t("transcription.huggingFace.errors.networkPolicy", {
            defaultValue: "This request was blocked by the network policy.",
          });
        default:
          return t("transcription.huggingFace.errors.generic", {
            error: fallback || code || "",
            defaultValue: "Hugging Face request failed. {{error}}",
          });
      }
    },
    [isWhisper, kind, reasonText, t]
  );

  const failure = useCallback(
    (
      result: { code?: string; reason?: string | null; error?: string } | null | undefined,
      error?: unknown
    ) => {
      const fallback = error instanceof Error ? error.message : result?.error;
      setMessage({ kind: "error", text: describeError(result?.code, result?.reason, fallback) });
    },
    [describeError]
  );

  // A pasted link to one file: say plainly when that file is missing or cannot be installed.
  const announceRequestedFile = useCallback(
    (result: HuggingFaceModelFilesResult, requestedPath: string) => {
      const file = result.files?.find((entry) => entry.path === requestedPath);
      if (!file) {
        setMessage({
          kind: "error",
          text: t("huggingFaceBrowser.requestedFile.missing", {
            file: requestedPath,
            defaultValue: "{{file}} is not a model file this category can install.",
          }),
        });
      } else if (!file.downloadable && !file.installed) {
        const reason = reasonText(file.reason);
        setMessage({
          kind: "error",
          text: reason
            ? t("huggingFaceBrowser.requestedFile.refused", {
                file: requestedPath,
                reason,
                defaultValue: "{{file}} can't be installed: {{reason}}",
              })
            : t("huggingFaceBrowser.requestedFile.unsupported", {
                file: requestedPath,
                defaultValue: "{{file}} can't be installed for this category.",
              }),
        });
      }
    },
    [reasonText, t]
  );

  const openRepo = useCallback(
    async (
      repoId: string,
      highlight: string | null = null,
      revision?: string,
      preloaded?: HuggingFaceModelFilesResult | null
    ) => {
      if (!bridge) return;
      const id = ++requestId.current;
      setMessage(null);
      setHighlightPath(highlight);
      setFileFilter("");
      if (preloaded?.success) {
        // Already checked by the main process with the search: no second round trip.
        setBusy(null);
        setPreverified(true);
        setListing({ ...preloaded, repo: preloaded.repo ?? repoId });
        return;
      }
      setBusy("list");
      setPreverified(false);
      try {
        const result = await bridge.list(repoId, revision, highlight ?? undefined);
        if (!mounted.current || id !== requestId.current) return;
        if (result?.success) {
          setListing({ ...result, repo: result.repo ?? repoId });
          if (highlight) announceRequestedFile(result, highlight);
        } else {
          setListing(null);
          failure(result);
        }
      } catch (error) {
        if (mounted.current && id === requestId.current) {
          setListing(null);
          failure(null, error);
        }
      } finally {
        if (mounted.current && id === requestId.current) setBusy(null);
      }
    },
    [announceRequestedFile, bridge, failure]
  );

  const appliedSort = appliedSearch?.sort ?? sort;
  const appliedParameters = appliedSearch?.parameters ?? parameters;

  const visibleRepos = useMemo(
    () =>
      repos
        ? directResult
          ? repos
          : arrangeRepos(
              // A preverified repository with nothing installable is never worth a click.
              repos.filter(
                (repo) => !repo.listing?.success || compatibleFiles(repo.listing).length > 0
              ),
              appliedSort,
              supportsParameters ? appliedParameters : "any"
            )
        : null,
    [appliedParameters, appliedSort, directResult, repos, supportsParameters]
  );

  const files = useMemo(
    () => (preverified ? compatibleFiles(listing) : (listing?.files ?? [])),
    [listing, preverified]
  );
  const fileNeedle = fileFilter.trim().toLowerCase();
  const visibleFiles = useMemo(
    () =>
      fileNeedle
        ? files.filter((file) =>
            [file.path, file.language, file.slot].some((part) =>
              part?.toLowerCase().includes(fileNeedle)
            )
          )
        : files,
    [fileNeedle, files]
  );

  reposRef.current = repos;
  visibleReposRef.current = visibleRepos;
  visibleFilesRef.current = visibleFiles;

  const runSearch = useCallback(
    async (
      nextQuery: string,
      nextSort: HuggingFaceModelSort,
      nextParameters: HuggingFaceModelParameters
    ) => {
      if (!bridge) return;
      const id = ++requestId.current;
      const trimmedQuery = nextQuery.trim();
      inFlightMoreRef.current = false;
      pendingPaginationFocusRef.current = null;
      setBusy("search");
      setMessage(null);
      try {
        const result = await bridge.search(trimmedQuery, nextSort, nextParameters);
        if (!mounted.current || id !== requestId.current) return;
        if (!result?.success) {
          failure(result);
          return;
        }
        if (typeof result.repo === "string" && result.repo) {
          // A pasted link resolved to one repository: jump straight to its files.
          submittedSearchRef.current = null;
          setAppliedSearch(null);
          setExhaustive(true);
          setDirectResult(true);
          setNextCursor(null);
          setRepos(result.repos ?? [{ id: result.repo }]);
          setBusy(null);
          await openRepo(result.repo, result.path ?? null, result.revision);
          return;
        }
        const submitted: SearchCriteria = {
          query: trimmedQuery,
          sort: nextSort,
          parameters: nextParameters,
        };
        submittedSearchRef.current = submitted;
        setAppliedSearch(submitted);
        setDirectResult(false);
        setExhaustive(result.exhaustive !== false);
        const nextPageCursor =
          !bridge.isLegacy && typeof result.nextCursor === "string" && result.nextCursor.length > 0
            ? result.nextCursor
            : null;
        setNextCursor(nextPageCursor);
        const mergedInitial = mergeRepos([], result.repos ?? []);
        setRepos(mergedInitial);
        // The official voice catalogue is one repository. Show the individual voices
        // immediately when there are several, so they each get their own download button.
        const voices =
          kind === "voice" && mergedInitial.length === 1 ? mergedInitial[0].listing : undefined;
        const showVoices = voices && (voices.files?.length ?? 0) > 1;
        setListing(showVoices ? voices : null);
        setPreverified(Boolean(showVoices));
        setFileFilter("");
        setHighlightPath(null);
      } catch (error) {
        if (mounted.current && id === requestId.current) failure(null, error);
      } finally {
        if (mounted.current && id === requestId.current)
          setBusy((b) => (b === "search" ? null : b));
      }
    },
    [bridge, failure, kind, openRepo]
  );

  const loadMore = useCallback(async () => {
    const submitted = submittedSearchRef.current;
    if (
      !bridge ||
      bridge.isLegacy ||
      !nextCursor ||
      !submitted ||
      busy !== null ||
      inFlightMoreRef.current
    ) {
      return;
    }
    const id = ++requestId.current;
    const cursor = nextCursor;
    inFlightMoreRef.current = true;
    setBusy("more");
    setMessage(null);
    try {
      const result = await bridge.search(
        submitted.query,
        submitted.sort,
        submitted.parameters,
        cursor
      );
      if (!mounted.current || id !== requestId.current) return;
      if (!result?.success) {
        failure(result);
        return;
      }
      const dedupedIncoming = mergeRepos([], result.repos ?? []);
      const prevVisibleRepoIds = new Set((visibleReposRef.current ?? []).map((repo) => repo.id));
      const prevVisibleFilePaths = new Set(visibleFilesRef.current.map((file) => file.path));
      pendingPaginationFocusRef.current = { prevVisibleRepoIds, prevVisibleFilePaths };

      const prevReposEmpty = (reposRef.current?.length ?? 0) === 0;
      const mergedSnapshot = mergeRepos(reposRef.current ?? [], dedupedIncoming);
      setRepos((current) => mergeRepos(current ?? [], dedupedIncoming));

      const shouldAutoOpenVoices =
        kind === "voice" &&
        prevReposEmpty &&
        mergedSnapshot.length === 1 &&
        Boolean(mergedSnapshot[0].listing?.success) &&
        (mergedSnapshot[0].listing?.files?.length ?? 0) > 1;

      setListing((current) => {
        if (current?.repo) {
          const matchedIncoming = dedupedIncoming.find(
            (entry) => entry.listing?.success && (entry.listing.repo ?? entry.id) === current.repo
          );
          if (matchedIncoming?.listing) {
            return mergeListings(current, matchedIncoming.listing);
          }
          return current;
        }
        if (shouldAutoOpenVoices) {
          return mergedSnapshot[0].listing ?? null;
        }
        return current;
      });
      if (shouldAutoOpenVoices) {
        setPreverified(true);
        setFileFilter("");
        setHighlightPath(null);
      }

      setExhaustive(result.exhaustive !== false);
      const nextPageCursor =
        typeof result.nextCursor === "string" &&
        result.nextCursor.length > 0 &&
        result.nextCursor !== cursor
          ? result.nextCursor
          : null;
      setNextCursor(nextPageCursor);
    } catch (error) {
      if (mounted.current && id === requestId.current) failure(null, error);
    } finally {
      if (id === requestId.current) {
        inFlightMoreRef.current = false;
      }
      if (mounted.current && id === requestId.current) {
        setBusy((b) => (b === "more" ? null : b));
      }
    }
  }, [bridge, busy, failure, kind, nextCursor]);

  useEffect(() => {
    if (busy !== null || !pendingPaginationFocusRef.current) return;
    const pending = pendingPaginationFocusRef.current;
    pendingPaginationFocusRef.current = null;

    const firstNewRepo = visibleRepos?.find((repo) => !pending.prevVisibleRepoIds.has(repo.id));
    if (firstNewRepo && reposListRef.current) {
      const buttons = reposListRef.current.querySelectorAll<HTMLButtonElement>("button[data-repo]");
      for (const button of buttons) {
        if (button.getAttribute("data-repo") === firstNewRepo.id) {
          button.focus();
          return;
        }
      }
    }

    const firstNewFile = visibleFiles.find((file) => !pending.prevVisibleFilePaths.has(file.path));
    if (firstNewFile && filesListRef.current && !nextCursor) {
      const items = filesListRef.current.querySelectorAll<HTMLLIElement>("li[data-file-path]");
      for (const item of items) {
        if (item.getAttribute("data-file-path") === firstNewFile.path) {
          const action = item.querySelector<HTMLElement>("button:not(:disabled)");
          if (action) {
            action.focus();
            return;
          }
        }
      }
    }

    if (loadMoreButtonRef.current && !loadMoreButtonRef.current.disabled) {
      loadMoreButtonRef.current.focus();
    }
  }, [busy, nextCursor, visibleFiles, visibleRepos]);

  // First open shows a browseable list right away, like a model catalog.
  useEffect(() => {
    if (!open || loadedOnce.current || !bridge) return;
    loadedOnce.current = true;
    void runSearch("", sort, parameters);
  }, [open, bridge, runSearch, sort, parameters]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen && repos === null) {
      loadedOnce.current = false;
    }
  };

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    void runSearch(query, sort, parameters);
  };

  const changeSort = (next: HuggingFaceModelSort) => {
    if (next === sort || !sortChoices.includes(next)) return;
    setSort(next);
    void runSearch(query, next, parameters);
  };

  const changeParameters = (next: HuggingFaceModelParameters) => {
    if (next === parameters) return;
    setParameters(next);
    void runSearch(query, sort, next);
  };

  const updateCachedFiles = useCallback(
    (
      update: (file: HuggingFaceModelFile, repo?: string, revision?: string) => HuggingFaceModelFile
    ) => {
      // An install or removal invalidates an older inventory read still in flight.
      inventoryRequest.current += 1;
      const updateListing = (
        current: HuggingFaceModelFilesResult | null | undefined,
        fallbackRepo?: string
      ) => {
        if (!current?.files) return current;
        let changed = false;
        const nextFiles = current.files.map((entry) => {
          const next = update(entry, current.repo ?? fallbackRepo, current.revision);
          if (next !== entry) changed = true;
          return next;
        });
        return changed ? { ...current, files: nextFiles } : current;
      };

      setListing((current) => updateListing(current) ?? null);
      setRepos((current) =>
        current
          ? current.map((entry) => {
              if (!entry.listing) return entry;
              const nextListing = updateListing(entry.listing, entry.id);
              return nextListing === entry.listing ? entry : { ...entry, listing: nextListing };
            })
          : current
      );
    },
    []
  );

  useEffect(() => {
    if (!bridge || !open) return;
    const refresh = () => {
      if (!reposRef.current) return;
      const id = ++inventoryRequest.current;
      void installedSlots(kind)
        .then((slots) => {
          if (!slots || id !== inventoryRequest.current) return;
          updateCachedFiles((file) => {
            if (!file.slot || (!file.downloadable && !file.installed)) return file;
            const key = file.legacyIdentity ? `${file.slot}:${file.legacyIdentity}` : file.slot;
            const slot = slots.has(key) ? file.slot : (file.downloadSlot ?? file.slot);
            const installed = slots.has(slot);
            return installed === file.installed && slot === file.slot
              ? file
              : { ...file, slot, installed, legacyIdentity: undefined };
          });
          setMessage((current) => (current?.slot && !slots.has(current.slot) ? null : current));
        })
        .catch(() => {
          // A failed inventory read says nothing about which files are installed.
        });
    };
    refresh();
    window.addEventListener(LOCAL_MODELS_CHANGED_EVENT, refresh);
    window.addEventListener("openwhispr-models-cleared", refresh);
    return () => {
      inventoryRequest.current += 1;
      window.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, refresh);
      window.removeEventListener("openwhispr-models-cleared", refresh);
    };
  }, [bridge, kind, open, updateCachedFiles]);

  const applyCompletion = useCallback(
    (
      job: Pick<HuggingFaceDownloadJob, "repo" | "path" | "revision">,
      result: HuggingFaceModelDownloadResult | null | undefined,
      error?: unknown
    ) => {
      const installedId = result?.model || result?.fileName;
      if (result?.success && installedId) {
        if (announcesModels) window.dispatchEvent(new Event(LOCAL_MODELS_CHANGED_EVENT));
        const name = (isWhisper && WHISPER_MODEL_INFO[installedId]?.name) || installedId;
        const slot = kind === "language" ? result.fileName : installedId;
        setMessage({
          kind: "success",
          slot,
          text: t("transcription.huggingFace.installed", {
            model: name,
            defaultValue: "{{model}} is ready to select.",
          }),
        });
        updateCachedFiles((file, repo, revision) => {
          if (!file.downloadable) return file;
          const sameFile =
            repo === (job.repo || result.source?.repo) &&
            file.path === (job.path || result.source?.path) &&
            (!job.revision || !revision || job.revision === revision);
          if (!sameFile && !(slot && (file.slot === slot || file.downloadSlot === slot)))
            return file;
          // Reinstalling a legacy translator gives it a new digest-qualified filename.
          return { ...file, installed: true, slot: slot ?? file.slot, legacyIdentity: undefined };
        });
        onInstalled?.(installedId);
      } else {
        const fallback = error instanceof Error ? error.message : result?.error;
        setMessage({
          kind: "error",
          text: describeError(result?.code, result?.reason, fallback),
        });
      }
    },
    [announcesModels, describeError, isWhisper, kind, onInstalled, t, updateCachedFiles]
  );

  const handleDownloadStateRef = useRef<(state: HuggingFaceDownloadState) => void>(() => {});
  handleDownloadStateRef.current = (state: HuggingFaceDownloadState) => {
    if (!mounted.current || state.kind !== kind) return;

    if (state.finished) {
      const finishedJob = normalizeDownloadJob(kind, state.finished.job);
      const active = activeLocalDownloadRef.current;
      if (active && isSameDownloadJob(active, finishedJob)) {
        if (!active.handled) {
          active.handled = true;
          applyCompletion(finishedJob, state.finished.result);
        }
      } else {
        const dedup = pendingBroadcastDedupRef.current;
        if (dedup && isSameDownloadJob(dedup, finishedJob)) {
          pendingBroadcastDedupRef.current = null;
        } else {
          applyCompletion(finishedJob, state.finished.result);
        }
      }
    }

    if (state.job) {
      pendingBroadcastDedupRef.current = null;
      setDownloading(normalizeDownloadJob(kind, state.job));
    } else {
      setDownloading(null);
    }
  };

  // Stay subscribed while mounted so progress persists across dialog open/close and remounts.
  useEffect(() => {
    if (!bridge || bridge.isLegacy) return;
    let cancelled = false;
    let sawStateEvent = false;
    const unsubscribe = api?.onHuggingFaceDownloadState?.((_event, state) => {
      if (cancelled || !state || state.kind !== kind) return;
      sawStateEvent = true;
      handleDownloadStateRef.current(state);
    });
    if (typeof api?.getHuggingFaceDownload === "function") {
      void Promise.resolve(api.getHuggingFaceDownload(kind))
        .then((job) => {
          if (cancelled || sawStateEvent) return;
          if (job && (!job.kind || job.kind === kind)) {
            setDownloading(normalizeDownloadJob(kind, job));
          } else if (!activeLocalDownloadRef.current) {
            setDownloading(null);
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [api, bridge, kind]);

  const downloadingPath = downloading?.path;
  useEffect(() => {
    if (
      !downloadingPath ||
      !isWhisper ||
      hasDownloadStateChannel ||
      !api?.onWhisperDownloadProgress
    ) {
      return;
    }
    return api.onWhisperDownloadProgress((_event, data) => {
      if (data?.type === "progress" && typeof data.percentage === "number") {
        const percentage = Math.max(0, Math.min(100, Math.round(data.percentage)));
        setDownloading((current) => (current ? { ...current, percentage } : current));
      }
    });
  }, [api, downloadingPath, hasDownloadStateChannel, isWhisper]);

  const download = useCallback(
    async (source: DownloadSource | null | undefined, file: HuggingFaceModelFile) => {
      const repo = source?.repo;
      const listingRevision = source?.revision;
      const revision = file.revision === null ? undefined : (file.revision ?? listingRevision);
      if (!bridge || !repo || downloading || activeLocalDownloadRef.current) return;

      const downloadKind = kind;
      const tracker: LocalDownloadTracker = {
        id: ++downloadSeqRef.current,
        kind: downloadKind,
        repo,
        path: file.path,
        revision,
        handled: false,
      };
      activeLocalDownloadRef.current = tracker;
      pendingBroadcastDedupRef.current = null;
      setDownloading({
        kind: downloadKind,
        repo,
        path: file.path,
        ...(revision !== undefined ? { revision } : {}),
        percentage: isWhisper ? 0 : null,
      });
      setMessage(null);
      let keepActiveJob = false;
      try {
        const request = revision ? { repo, path: file.path, revision } : { repo, path: file.path };
        const result = await bridge.download(request);
        if (!mounted.current || prevKind.current !== downloadKind) return;
        if (tracker.handled) return;
        tracker.handled = true;
        if (result?.code === "DOWNLOAD_IN_PROGRESS") {
          applyCompletion({ repo, path: file.path, revision }, result);
          if (!bridge.isLegacy && typeof api?.getHuggingFaceDownload === "function") {
            keepActiveJob = true;
            void Promise.resolve(api.getHuggingFaceDownload(downloadKind))
              .then((job) => {
                if (!mounted.current || prevKind.current !== downloadKind) return;
                setDownloading(
                  job && (!job.kind || job.kind === downloadKind)
                    ? normalizeDownloadJob(downloadKind, job)
                    : null
                );
              })
              .catch(() => {});
          }
          return;
        }
        if (hasDownloadStateChannel) {
          pendingBroadcastDedupRef.current = {
            kind: downloadKind,
            repo,
            path: file.path,
            revision,
          };
        }
        applyCompletion({ repo, path: file.path, revision }, result);
      } catch (error) {
        if (!mounted.current || prevKind.current !== downloadKind) return;
        if (!tracker.handled) {
          tracker.handled = true;
          if (hasDownloadStateChannel) {
            pendingBroadcastDedupRef.current = {
              kind: downloadKind,
              repo,
              path: file.path,
              revision,
            };
          }
          applyCompletion({ repo, path: file.path, revision }, null, error);
        }
      } finally {
        if (activeLocalDownloadRef.current?.id === tracker.id) {
          activeLocalDownloadRef.current = null;
        }
        if (!keepActiveJob && mounted.current && prevKind.current === downloadKind) {
          setDownloading((current) => {
            if (!current) return null;
            return isSameDownloadJob(tracker, current) ? null : current;
          });
        }
      }
    },
    [api, applyCompletion, bridge, downloading, hasDownloadStateChannel, isWhisper, kind]
  );

  const highlightedRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (!highlightPath || !listing) return;
    highlightedRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [highlightPath, listing]);

  if (!bridge) return null;

  const kindTitle = t(`huggingFaceBrowser.kinds.${kind}.title`, {
    defaultValue:
      kind === "whisper"
        ? "Speech recognition models"
        : kind === "translation"
          ? "Translation models"
          : kind === "language"
            ? "Language models"
            : "Voice models",
  });
  const kindDescription = t(`huggingFaceBrowser.kinds.${kind}.description`, {
    defaultValue:
      kind === "whisper"
        ? "Public whisper.cpp GGML (.bin) models from Hugging Face. Each file is checked before it is installed."
        : kind === "translation"
          ? "Public GGUF translation models from Hugging Face. Each file is checked before it is installed."
          : kind === "language"
            ? "Public GGUF text models from Hugging Face. Each file is checked before it is installed."
            : "Public text-to-speech voices from Hugging Face. Each file is checked before it is installed.",
  });

  const selectedRepo = listing?.repo ? repos?.find((repo) => repo.id === listing.repo) : undefined;
  const hubUrl = isOfficialHubUrl(listing?.url)
    ? listing.url
    : isOfficialHubUrl(selectedRepo?.url)
      ? selectedRepo.url
      : null;
  const statusText =
    busy === "search"
      ? t("huggingFaceBrowser.loadingResults", { defaultValue: "Searching Hugging Face…" })
      : busy === "more"
        ? t("huggingFaceBrowser.loadingMore", { defaultValue: "Loading more…" })
        : busy === "list"
          ? t("huggingFaceBrowser.loadingFiles", { defaultValue: "Loading files…" })
          : "";

  const downloadingText = t("huggingFaceBrowser.downloading", { defaultValue: "Downloading…" });
  const downloadingFileLabel = downloading
    ? t("huggingFaceBrowser.downloadingFile", {
        file: formatFileName(downloading.path),
        defaultValue: "Downloading {{file}}",
      })
    : "";
  const cancelDownload =
    isWhisper && api?.cancelWhisperDownload ? () => void api.cancelWhisperDownload?.() : undefined;
  const cancelLabel = t("transcription.huggingFace.cancel", { defaultValue: "Cancel" });

  const sortLabels: Record<HuggingFaceModelSort, string> = {
    trending: t("huggingFaceBrowser.sort.trending", { defaultValue: "Trending" }),
    likes: t("huggingFaceBrowser.sort.likes", { defaultValue: "Most liked" }),
    popular: t("huggingFaceBrowser.sort.popular", { defaultValue: "Most downloaded" }),
    created: t("huggingFaceBrowser.sort.created", { defaultValue: "Newest" }),
    recent: t("huggingFaceBrowser.sort.recent", { defaultValue: "Recently updated" }),
    largest: t("huggingFaceBrowser.sort.largest", { defaultValue: "Largest first" }),
    smallest: t("huggingFaceBrowser.sort.smallest", { defaultValue: "Smallest first" }),
  };
  const parameterLabels: Record<HuggingFaceModelParameters, string> = {
    any: t("huggingFaceBrowser.parameters.any", { defaultValue: "Any size" }),
    small: t("huggingFaceBrowser.parameters.small", { defaultValue: "Small (under 3B)" }),
    medium: t("huggingFaceBrowser.parameters.medium", { defaultValue: "Medium (3–8B)" }),
    large: t("huggingFaceBrowser.parameters.large", { defaultValue: "Large (over 8B)" }),
  };
  const canLoadMore = Boolean(!directResult && nextCursor && visibleRepos !== null);
  const selectClass =
    "h-8 rounded-md border border-border bg-surface-1 px-2 text-xs text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 dark:border-border-subtle";
  const listingTrusted = listing?.trusted ?? selectedRepo?.trusted;
  const pageVoicesInDetails = kind === "voice" && listing?.repo === "rhasspy/piper-voices";
  const loadMoreButton = (
    <Button
      ref={loadMoreButtonRef}
      type="button"
      size="sm"
      variant="outline"
      className="h-8 w-full text-xs"
      data-testid={`${prefix}-load-more`}
      disabled={busy !== null}
      onClick={() => void loadMore()}
    >
      {busy === "more" && <Loader2 size={12} className="me-1.5 animate-spin" aria-hidden="true" />}
      {busy === "more"
        ? t("huggingFaceBrowser.loadingMore", { defaultValue: "Loading more…" })
        : t("huggingFaceBrowser.loadMore", { defaultValue: "Load more" })}
    </Button>
  );

  const markRemoved = (slot: string) => {
    setMessage((current) => (current?.slot === slot ? null : current));
    updateCachedFiles((file) =>
      file.slot === slot
        ? { ...file, installed: false, slot: file.downloadSlot ?? slot, legacyIdentity: undefined }
        : file
    );
  };

  return (
    <div
      data-testid={`${prefix}-browser`}
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-border bg-surface-1 p-2.5",
        className
      )}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-xs font-medium text-foreground">
          {t("transcription.huggingFace.title", { defaultValue: "Find on Hugging Face" })}
        </p>
        <p className="text-xs leading-snug text-muted-foreground">{kindDescription}</p>
      </div>

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogTrigger asChild>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-8 shrink-0 px-3 text-xs"
            data-testid={`${prefix}-open`}
          >
            <Search size={12} className="me-1.5" />
            {t("huggingFaceBrowser.open", { defaultValue: "Browse models" })}
          </Button>
        </DialogTrigger>
        <DialogContent
          data-testid={`${prefix}-dialog`}
          className="flex h-[min(88vh,720px)] max-w-3xl flex-col gap-0 overflow-hidden p-0"
        >
          <DialogHeader className="shrink-0 space-y-1 border-b border-border px-5 pb-3 pt-5 pe-12">
            <DialogTitle className="text-base">{kindTitle}</DialogTitle>
            <DialogDescription className="text-xs leading-snug">
              {kindDescription}
            </DialogDescription>
          </DialogHeader>

          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-5 py-3">
            <form className="flex min-w-[14rem] flex-1 gap-2" onSubmit={submitSearch} role="search">
              <Input
                data-testid={`${prefix}-query`}
                value={query}
                maxLength={1024}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("huggingFaceBrowser.placeholder", {
                  defaultValue: "Search by name or paste a huggingface.co link",
                })}
                aria-label={t("transcription.huggingFace.searchLabel", {
                  defaultValue: "Search Hugging Face",
                })}
                className="h-8 text-xs"
              />
              <Button
                type="submit"
                data-testid={`${prefix}-search`}
                size="sm"
                variant="outline"
                className="h-8 shrink-0 px-3 text-xs"
                disabled={busy !== null}
              >
                <Search size={12} className="me-1.5" />
                {t("transcription.huggingFace.search", { defaultValue: "Search" })}
              </Button>
            </form>
            <div className="flex flex-wrap items-center gap-2">
              {kind !== "voice" && (
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span>{t("huggingFaceBrowser.sort.label", { defaultValue: "Sort" })}</span>
                  <select
                    data-testid={`${prefix}-sort`}
                    className={selectClass}
                    value={sort}
                    disabled={busy !== null}
                    onChange={(event) => changeSort(event.target.value as HuggingFaceModelSort)}
                  >
                    {sortChoices.map((value) => (
                      <option key={value} value={value}>
                        {sortLabels[value]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {supportsParameters && (
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span>
                    {t("huggingFaceBrowser.parameters.label", { defaultValue: "Parameters" })}
                  </span>
                  <select
                    data-testid={`${prefix}-parameters`}
                    className={selectClass}
                    value={parameters}
                    disabled={busy !== null}
                    onChange={(event) =>
                      changeParameters(event.target.value as HuggingFaceModelParameters)
                    }
                  >
                    {PARAMETER_BUCKETS.map((value) => (
                      <option key={value} value={value}>
                        {parameterLabels[value]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          </div>

          {downloading && (
            <div className="shrink-0 border-b border-border bg-surface-1/60 px-5 py-2.5">
              <DownloadProgressBanner
                job={downloading}
                ariaLabel={downloadingFileLabel}
                downloadingLabel={downloadingText}
                onCancel={cancelDownload}
                cancelLabel={cancelLabel}
                testId={`${prefix}-download-progress`}
                cancelTestId={`${prefix}-download-cancel`}
              />
            </div>
          )}

          <div className="grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <section
              aria-label={t("huggingFaceBrowser.resultsLabel", { defaultValue: "Repositories" })}
              aria-busy={busy === "search" || busy === "more" ? "true" : undefined}
              className={cn(
                "min-h-0 overflow-y-auto border-border sm:border-e",
                listing && "hidden sm:block"
              )}
            >
              {(sort === "largest" || sort === "smallest") && Boolean(visibleRepos?.length) && (
                <p className="border-b border-border px-5 py-2 text-[11px] text-muted-foreground">
                  {t("huggingFaceBrowser.sizeSortScope", {
                    defaultValue: "Sorted by parameter count within the results already loaded.",
                  })}
                </p>
              )}
              {!exhaustive && visibleRepos && visibleRepos.length > 0 && (
                <p
                  className="border-b border-border px-5 py-2 text-[11px] leading-snug text-muted-foreground"
                  data-testid={`${prefix}-partial`}
                >
                  {t("huggingFaceBrowser.partialResults", {
                    defaultValue:
                      "Sorted and filtered within the results Hugging Face returned; refine the search to see others.",
                  })}
                </p>
              )}
              {visibleRepos === null && busy === "search" ? (
                <p className="flex items-center gap-1.5 px-5 py-4 text-xs text-muted-foreground">
                  <Loader2 size={12} className="animate-spin" />
                  {statusText}
                </p>
              ) : visibleRepos && visibleRepos.length === 0 ? (
                <p className="px-5 py-4 text-xs text-muted-foreground">
                  {canLoadMore
                    ? t("huggingFaceBrowser.noResultsOnPage", {
                        defaultValue: "No matching models on this page yet.",
                      })
                    : t("transcription.huggingFace.noResults", {
                        defaultValue: "No repositories found.",
                      })}
                </p>
              ) : (
                <ul ref={reposListRef} className="space-y-0.5 p-2" data-testid={`${prefix}-repos`}>
                  {(visibleRepos ?? []).map((repo) => {
                    const selected = listing?.repo === repo.id;
                    const [owner, ...rest] = repo.id.split("/");
                    const name =
                      kind === "voice" && repo.id === "rhasspy/piper-voices"
                        ? t("huggingFaceBrowser.piperCatalog", {
                            defaultValue: "Piper voice catalogue",
                          })
                        : rest.join("/") || owner;
                    const downloads = formatCount(repo.downloads);
                    const likes = formatCount(repo.likes);
                    const updated = formatDate(repo.lastModified);
                    const created = appliedSort === "created" ? formatDate(repo.createdAt) : null;
                    const paramCount = formatParameters(repo.parameters);
                    // A single variant can show its status without opening the repository.
                    const variants = repo.listing?.success ? compatibleFiles(repo.listing) : [];
                    const only = variants.length === 1 ? variants[0] : null;
                    const onlyRepo = repo.listing?.repo ?? repo.id;
                    const onlyDownloading =
                      !!only &&
                      downloading?.repo === onlyRepo &&
                      downloading.path === only.path &&
                      (!downloading.revision ||
                        !repo.listing?.revision ||
                        downloading.revision === repo.listing.revision);
                    return (
                      <li key={repo.id} className="flex items-center gap-1">
                        <button
                          type="button"
                          aria-current={selected ? "true" : undefined}
                          aria-label={repo.id}
                          data-repo={repo.id}
                          className={cn(
                            "min-w-0 flex-1 rounded-md px-3 py-2 text-start transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
                            selected
                              ? "bg-primary/10"
                              : "hover:bg-muted/50 dark:hover:bg-surface-raised"
                          )}
                          onClick={() => void openRepo(repo.id, null, undefined, repo.listing)}
                          disabled={busy !== null}
                        >
                          <span className="block truncate text-xs font-medium text-foreground">
                            {name}
                          </span>
                          {rest.length > 0 && (
                            <span className="block truncate text-[11px] text-muted-foreground">
                              {owner}
                            </span>
                          )}
                          <span className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
                            {repo.trusted && (
                              <Badge variant="success" className="px-1.5 py-0 text-[10px]">
                                {t("transcription.huggingFace.trusted", {
                                  defaultValue: "Supported publisher",
                                })}
                              </Badge>
                            )}
                            {repo.gated && (
                              <Badge variant="warning" className="px-1.5 py-0 text-[10px]">
                                {t("huggingFaceBrowser.gated", {
                                  defaultValue: "Account required",
                                })}
                              </Badge>
                            )}
                            {paramCount && (
                              <Badge variant="info" className="px-1.5 py-0 text-[10px]">
                                {t("huggingFaceBrowser.parameterCount", {
                                  count: paramCount,
                                  defaultValue: "{{count}} params",
                                })}
                              </Badge>
                            )}
                            {(isWhisper || kind === "voice") && variants.length > 1 && (
                              <span>
                                {t("huggingFaceBrowser.compatibleFiles", {
                                  total: variants.length,
                                  defaultValue: "Compatible files: {{total}}",
                                })}
                              </span>
                            )}
                            <LanguageBadges languages={repo.languages ?? []} />
                            {downloads && (
                              <span className="inline-flex items-center gap-0.5">
                                <Download size={10} aria-hidden="true" />
                                {t("huggingFaceBrowser.downloads", {
                                  formatted: downloads,
                                  defaultValue: "Downloads {{formatted}}",
                                })}
                              </span>
                            )}
                            {likes && (
                              <span>
                                {t("huggingFaceBrowser.likes", {
                                  formatted: likes,
                                  defaultValue: "Likes {{formatted}}",
                                })}
                              </span>
                            )}
                            {created && (
                              <span>
                                {t("huggingFaceBrowser.created", {
                                  date: created,
                                  defaultValue: "Created {{date}}",
                                })}
                              </span>
                            )}
                            {updated && !created && (
                              <span>
                                {t("huggingFaceBrowser.updated", {
                                  date: updated,
                                  defaultValue: "Updated {{date}}",
                                })}
                              </span>
                            )}
                          </span>
                        </button>
                        {only &&
                          (only.installed && !onlyDownloading ? (
                            <span
                              className="inline-flex shrink-0 items-center gap-1 px-2 text-xs text-success"
                              data-testid={`${prefix}-repo-installed`}
                            >
                              <Check size={12} />
                              {t("transcription.huggingFace.installedBadge", {
                                defaultValue: "Installed",
                              })}
                            </span>
                          ) : onlyDownloading ? (
                            <span
                              className="inline-flex shrink-0 items-center gap-1 px-2 text-xs text-muted-foreground"
                              role="status"
                              data-testid={`${prefix}-repo-progress`}
                            >
                              <Loader2 size={12} className="animate-spin" />
                              {downloading?.percentage !== null &&
                              downloading?.percentage !== undefined
                                ? `${downloading.percentage}%`
                                : downloadingText}
                            </span>
                          ) : null)}
                      </li>
                    );
                  })}
                </ul>
              )}
              {canLoadMore && !pageVoicesInDetails && (
                <div className="px-3 pb-3 pt-1">{loadMoreButton}</div>
              )}
            </section>

            <section
              aria-label={t("huggingFaceBrowser.detailsLabel", {
                defaultValue: "Repository files",
              })}
              className={cn("min-h-0 overflow-y-auto", !listing && "hidden sm:block")}
            >
              {listing ? (
                <div className="space-y-2 p-4" data-testid={`${prefix}-files`}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      data-testid={`${prefix}-back`}
                      onClick={() => {
                        setListing(null);
                        setPreverified(false);
                        setHighlightPath(null);
                      }}
                    >
                      <ArrowLeft size={12} className="me-1 rtl:rotate-180" />
                      {t("transcription.huggingFace.back", { defaultValue: "Back to results" })}
                    </Button>
                    <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                      {kind === "voice" && listing.repo === "rhasspy/piper-voices"
                        ? t("huggingFaceBrowser.piperCatalog", {
                            defaultValue: "Piper voice catalogue",
                          })
                        : listing.repo}
                    </h3>
                    {hubUrl && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs text-muted-foreground"
                        data-testid={`${prefix}-open-hub`}
                        onClick={() => openExternalLink(hubUrl)}
                      >
                        <ExternalLink size={11} className="me-1" />
                        {t("transcription.huggingFace.openHub", {
                          defaultValue: "Open on Hugging Face",
                        })}
                      </Button>
                    )}
                  </div>
                  {(listingTrusted || listing.revision) && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                      {listingTrusted && (
                        <Badge variant="success" className="px-1.5 py-0 text-[10px]">
                          {t("transcription.huggingFace.trusted", {
                            defaultValue: "Supported publisher",
                          })}
                        </Badge>
                      )}
                      {listing.revision && (
                        <span className="font-mono">
                          {t("huggingFaceBrowser.revision", {
                            revision: formatRevision(listing.revision),
                            defaultValue: "Revision {{revision}}",
                          })}
                        </span>
                      )}
                    </div>
                  )}

                  {files.length > 1 && (
                    <Input
                      value={fileFilter}
                      onChange={(event) => setFileFilter(event.target.value)}
                      aria-label={t("huggingFaceBrowser.filterFiles")}
                      placeholder={t("huggingFaceBrowser.filterFiles")}
                      type="search"
                      className="h-8 text-xs"
                    />
                  )}
                  {visibleFiles.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {fileNeedle
                        ? t("huggingFaceBrowser.noMatchingFiles")
                        : isWhisper
                          ? t("transcription.huggingFace.noFiles", {
                              defaultValue: "This repository has no Whisper GGML (.bin) files.",
                            })
                          : t("huggingFaceBrowser.noFiles", {
                              defaultValue: "This repository has no files for this category.",
                            })}
                    </p>
                  ) : (
                    <ul
                      ref={filesListRef}
                      className="divide-y divide-border rounded-md border border-border"
                    >
                      {visibleFiles.map((file) => {
                        const slotName =
                          isWhisper && file.slot ? WHISPER_MODEL_INFO[file.slot]?.name : null;
                        const isDownloading =
                          downloading?.repo === listing.repo &&
                          downloading.path === file.path &&
                          (!downloading.revision ||
                            !listing.revision ||
                            downloading.revision === listing.revision);
                        const highlighted = highlightPath === file.path;
                        const isVoice = kind === "voice";
                        const label = isVoice ? voiceModelLabel(file.path) : file.path;
                        const detail = [
                          isVoice ? file.path.split("/").pop() : slotName,
                          formatBytes(file.sizeBytes),
                          reasonText(file.reason),
                        ]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <li
                            key={file.path}
                            ref={highlighted ? highlightedRef : undefined}
                            data-file-path={file.path}
                            data-highlighted={highlighted ? "true" : undefined}
                            className={cn(
                              "flex items-center gap-2 px-3 py-2 text-xs",
                              highlighted && "bg-primary/10"
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={cn(
                                    "truncate text-foreground",
                                    !isVoice && "font-mono"
                                  )}
                                  title={file.path}
                                >
                                  {label}
                                </span>
                                <LanguageBadges languages={[file.language]} />
                              </div>
                              {detail && <p className="truncate text-muted-foreground">{detail}</p>}
                            </div>
                            {file.installed && !isDownloading ? (
                              <span className="inline-flex shrink-0 items-center gap-1 text-success">
                                <Check size={12} />
                                {t("transcription.huggingFace.installedBadge", {
                                  defaultValue: "Installed",
                                })}
                              </span>
                            ) : isDownloading ? (
                              <span
                                className="inline-flex shrink-0 items-center gap-1.5 text-muted-foreground"
                                role="status"
                                data-testid={`${prefix}-progress`}
                              >
                                <Loader2 size={12} className="animate-spin" />
                                <span>
                                  {downloading?.percentage !== null &&
                                  downloading?.percentage !== undefined
                                    ? `${downloading.percentage}%`
                                    : downloadingText}
                                </span>
                                {cancelDownload && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 px-1.5"
                                    data-testid={`${prefix}-cancel`}
                                    aria-label={cancelLabel}
                                    onClick={cancelDownload}
                                  >
                                    <X size={12} />
                                  </Button>
                                )}
                              </span>
                            ) : file.downloadable ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-7 shrink-0 px-2 text-xs"
                                data-testid={`${prefix}-download`}
                                aria-label={`${t("transcription.huggingFace.download", {
                                  defaultValue: "Download",
                                })} ${file.path}`}
                                disabled={downloading !== null}
                                onClick={() =>
                                  void download(
                                    listing.repo
                                      ? { repo: listing.repo, revision: listing.revision }
                                      : null,
                                    file
                                  )
                                }
                              >
                                <Download size={12} className="me-1" />
                                {t("transcription.huggingFace.download", {
                                  defaultValue: "Download",
                                })}
                              </Button>
                            ) : null}
                            {file.installed && file.downloadable && !isDownloading && file.slot && (
                              <HubModelRemoveButton
                                kind={kind}
                                slot={file.slot}
                                expectedIdentity={file.legacyIdentity}
                                label={slotName || file.path.split("/").pop() || file.path}
                                onRemoved={() => markRemoved(file.slot!)}
                                onError={(text) => setMessage({ kind: "error", text })}
                              />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {canLoadMore && pageVoicesInDetails && loadMoreButton}
                  {isWhisper && (listing.ggufCount ?? 0) > 0 && (
                    <p className="text-xs leading-snug text-muted-foreground/80">
                      {t("transcription.huggingFace.ggufNote", {
                        count: listing.ggufCount,
                        defaultValue: "{{count}} GGUF files require a different engine.",
                      })}
                    </p>
                  )}
                </div>
              ) : (
                <p className="px-5 py-4 text-xs text-muted-foreground">
                  {busy === "list"
                    ? statusText
                    : t("huggingFaceBrowser.selectRepo", {
                        defaultValue: "Choose a repository to see its files.",
                      })}
                </p>
              )}
            </section>
          </div>

          <div className="min-h-[2.25rem] shrink-0 border-t border-border px-5 py-2">
            {message ? (
              <p
                role={message.kind === "error" ? "alert" : "status"}
                className={cn(
                  "text-xs leading-snug",
                  message.kind === "error" ? "text-destructive" : "text-success"
                )}
              >
                {message.text}
              </p>
            ) : (
              <p
                role="status"
                aria-live="polite"
                className="flex items-center gap-1.5 text-xs text-muted-foreground"
                data-testid={`${prefix}-status`}
              >
                {busy && <Loader2 size={12} className="animate-spin" />}
                {statusText}
              </p>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {downloading && !open && (
        <div className="basis-full pt-1">
          <DownloadProgressBanner
            job={downloading}
            ariaLabel={downloadingFileLabel}
            downloadingLabel={downloadingText}
            onCancel={cancelDownload}
            cancelLabel={cancelLabel}
            testId={`${prefix}-download-progress`}
            cancelTestId={`${prefix}-download-cancel`}
          />
        </div>
      )}
    </div>
  );
}
