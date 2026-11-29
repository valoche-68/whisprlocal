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
  code?: string;
  error?: string;
}

export interface HuggingFaceModelFile {
  path: string;
  downloadable: boolean;
  installed: boolean;
  slot?: string | null;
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

export interface HuggingFaceModelBridge {
  searchHuggingFaceModels?: (
    kind: HuggingFaceModelKind,
    query: string,
    sort: HuggingFaceModelSort,
    parameters?: HuggingFaceModelParameters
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
  search: (
    query: string,
    sort: HuggingFaceModelSort,
    parameters: HuggingFaceModelParameters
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
      search: (query, sort, parameters) =>
        hasParameters(kind)
          ? searchHuggingFaceModels(kind, query, sort, parameters)
          : searchHuggingFaceModels(kind, query, sort),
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
      search: (query) => searchHuggingFaceWhisper(query),
      list: (repo) => listHuggingFaceWhisperFiles(repo),
      download: (request) => downloadHuggingFaceWhisperFile(request),
    };
  }
  return null;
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

type Message = { kind: "error" | "success"; text: string };

/** Where a download comes from: a listing's repository, pinned to its revision when known. */
type DownloadSource = { repo: string; revision?: string };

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
  const isWhisper = kind === "whisper";
  // Installed speech and language models are listed by pickers that refresh on this event.
  const announcesModels = kind === "whisper" || kind === "language";

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const sortChoices = SORTS_BY_KIND[kind];
  const supportsParameters = hasParameters(kind);
  const [sort, setSort] = useState<HuggingFaceModelSort>(DEFAULT_HUGGING_FACE_SORT);
  const [parameters, setParameters] = useState<HuggingFaceModelParameters>("any");
  const [exhaustive, setExhaustive] = useState(true);
  const [directResult, setDirectResult] = useState(false);
  const [repos, setRepos] = useState<HuggingFaceModelRepo[] | null>(null);
  const [listing, setListing] = useState<HuggingFaceModelFilesResult | null>(null);
  // true when the listing came preverified with a search result: only compatible files show.
  const [preverified, setPreverified] = useState(false);
  const [fileFilter, setFileFilter] = useState("");
  const [highlightPath, setHighlightPath] = useState<string | null>(null);
  const [busy, setBusy] = useState<"search" | "list" | null>(null);
  const [downloading, setDownloading] = useState<{
    repo: string;
    path: string;
    percentage: number | null;
  } | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const mounted = useRef(true);
  const requestId = useRef(0);
  const loadedOnce = useRef(false);
  const prevKind = useRef(kind);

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
    setQuery("");
    setSort(DEFAULT_HUGGING_FACE_SORT);
    setParameters("any");
    setExhaustive(true);
    setDirectResult(false);
    setRepos(null);
    setListing(null);
    setPreverified(false);
    setFileFilter("");
    setHighlightPath(null);
    setBusy(null);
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
    [isWhisper, reasonText, t]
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

  const runSearch = useCallback(
    async (
      nextQuery: string,
      nextSort: HuggingFaceModelSort,
      nextParameters: HuggingFaceModelParameters
    ) => {
      if (!bridge) return;
      const id = ++requestId.current;
      setBusy("search");
      setMessage(null);
      try {
        const result = await bridge.search(nextQuery.trim(), nextSort, nextParameters);
        if (!mounted.current || id !== requestId.current) return;
        if (!result?.success) {
          failure(result);
          return;
        }
        if (typeof result.repo === "string" && result.repo) {
          // A pasted link resolved to one repository: jump straight to its files.
          setExhaustive(true);
          setDirectResult(true);
          setRepos(result.repos ?? [{ id: result.repo }]);
          setBusy(null);
          await openRepo(result.repo, result.path ?? null, result.revision);
          return;
        }
        setDirectResult(false);
        setExhaustive(result.exhaustive !== false);
        setRepos(result.repos ?? []);
        // The official voice catalogue is one repository. Show the individual voices
        // immediately when there are several, so they each get their own download button.
        const voices =
          kind === "voice" && result.repos?.length === 1 ? result.repos[0].listing : undefined;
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

  const downloadingPath = downloading?.path;
  useEffect(() => {
    if (!downloadingPath || !isWhisper || !api?.onWhisperDownloadProgress) return;
    return api.onWhisperDownloadProgress((_event, data) => {
      if (data?.type === "progress" && typeof data.percentage === "number") {
        const percentage = Math.max(0, Math.min(100, Math.round(data.percentage)));
        setDownloading((current) => (current ? { ...current, percentage } : current));
      }
    });
  }, [api, downloadingPath, isWhisper]);

  const download = useCallback(
    async (source: DownloadSource | null | undefined, file: HuggingFaceModelFile) => {
      const repo = source?.repo;
      const listingRevision = source?.revision;
      const revision = file.revision === null ? undefined : (file.revision ?? listingRevision);
      if (!bridge || !repo || downloading) return;
      setDownloading({ repo, path: file.path, percentage: isWhisper ? 0 : null });
      setMessage(null);
      try {
        const request = revision ? { repo, path: file.path, revision } : { repo, path: file.path };
        const result = await bridge.download(request);
        if (!mounted.current) return;
        const installedId = result?.model || result?.fileName;
        if (result?.success && installedId) {
          if (announcesModels) window.dispatchEvent(new Event(LOCAL_MODELS_CHANGED_EVENT));
          const name = (isWhisper && WHISPER_MODEL_INFO[installedId]?.name) || installedId;
          setMessage({
            kind: "success",
            text: t("transcription.huggingFace.installed", {
              model: name,
              defaultValue: "{{model}} is ready to select.",
            }),
          });
          const markInstalled = (
            current: HuggingFaceModelFilesResult | null | undefined,
            fallbackRepo?: string
          ) =>
            current &&
            (current.repo ?? fallbackRepo) === repo &&
            (!listingRevision || current.revision === listingRevision)
              ? {
                  ...current,
                  files: current.files?.map((entry) =>
                    entry.path === file.path || (!!entry.slot && entry.slot === result.model)
                      ? { ...entry, installed: true }
                      : entry
                  ),
                }
              : current;
          setListing((current) => markInstalled(current) ?? null);
          setRepos((current) =>
            current
              ? current.map((entry) =>
                  entry.listing
                    ? { ...entry, listing: markInstalled(entry.listing, entry.id) }
                    : entry
                )
              : current
          );
          onInstalled?.(installedId);
        } else {
          setMessage({
            kind: "error",
            text: describeError(result?.code, result?.reason, result?.error),
          });
        }
      } catch (error) {
        if (mounted.current)
          setMessage({
            kind: "error",
            text: describeError(undefined, undefined, error instanceof Error ? error.message : ""),
          });
      } finally {
        if (mounted.current) setDownloading(null);
      }
    },
    [announcesModels, bridge, describeError, downloading, isWhisper, onInstalled, t]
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

  const files = preverified ? compatibleFiles(listing) : (listing?.files ?? []);
  const fileNeedle = fileFilter.trim().toLowerCase();
  const visibleFiles = fileNeedle
    ? files.filter((file) =>
        [file.path, file.language, file.slot].some((part) =>
          part?.toLowerCase().includes(fileNeedle)
        )
      )
    : files;
  const selectedRepo = listing?.repo ? repos?.find((repo) => repo.id === listing.repo) : undefined;
  const hubUrl = isOfficialHubUrl(listing?.url)
    ? listing.url
    : isOfficialHubUrl(selectedRepo?.url)
      ? selectedRepo.url
      : null;
  const statusText =
    busy === "search"
      ? t("huggingFaceBrowser.loadingResults", { defaultValue: "Searching Hugging Face…" })
      : busy === "list"
        ? t("huggingFaceBrowser.loadingFiles", { defaultValue: "Loading files…" })
        : "";

  const downloadLabel =
    downloading && downloading.percentage !== null
      ? t("huggingFaceBrowser.downloadingPercent", {
          percentage: downloading.percentage,
          defaultValue: "Downloading… {{percentage}}%",
        })
      : t("huggingFaceBrowser.downloading", { defaultValue: "Downloading…" });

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
  const visibleRepos = repos
    ? directResult
      ? repos
      : arrangeRepos(
          // A preverified repository with nothing installable is never worth a click.
          repos.filter(
            (repo) => !repo.listing?.success || compatibleFiles(repo.listing).length > 0
          ),
          sort,
          supportsParameters ? parameters : "any"
        )
    : null;
  const selectClass =
    "h-8 rounded-md border border-border bg-surface-1 px-2 text-xs text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 dark:border-border-subtle";
  const listingTrusted = listing?.trusted ?? selectedRepo?.trusted;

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
        {downloading && !open && (
          <p className="inline-flex items-center gap-1 text-xs text-muted-foreground" role="status">
            <Loader2 size={11} className="animate-spin" />
            {downloadLabel}
          </p>
        )}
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
          className="flex max-h-[min(88vh,720px)] max-w-3xl flex-col gap-0 overflow-hidden p-0"
        >
          <DialogHeader className="space-y-1 border-b border-border px-5 pb-3 pt-5 pe-12">
            <DialogTitle className="text-base">{kindTitle}</DialogTitle>
            <DialogDescription className="text-xs leading-snug">
              {kindDescription}
            </DialogDescription>
          </DialogHeader>

          <div className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3">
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

          <div className="grid min-h-0 flex-1 grid-cols-1 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
            <section
              aria-label={t("huggingFaceBrowser.resultsLabel", { defaultValue: "Repositories" })}
              className={cn(
                "min-h-[14rem] overflow-y-auto border-border sm:border-e",
                listing && "hidden sm:block"
              )}
            >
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
                  {t("transcription.huggingFace.noResults", {
                    defaultValue: "No repositories found.",
                  })}
                </p>
              ) : (
                <ul className="space-y-0.5 p-2" data-testid={`${prefix}-repos`}>
                  {(visibleRepos ?? []).map((repo) => {
                    const selected = listing?.repo === repo.id;
                    const [owner, ...rest] = repo.id.split("/");
                    const name = rest.join("/") || owner;
                    const downloads = formatCount(repo.downloads);
                    const likes = formatCount(repo.likes);
                    const updated = formatDate(repo.lastModified);
                    const created = sort === "created" ? formatDate(repo.createdAt) : null;
                    const paramCount = formatParameters(repo.parameters);
                    // Exactly one compatible variant: it downloads straight from the results.
                    const variants = repo.listing?.success ? compatibleFiles(repo.listing) : [];
                    const only = variants.length === 1 ? variants[0] : null;
                    const onlyRepo = repo.listing?.repo ?? repo.id;
                    const onlyDownloading =
                      !!only && downloading?.repo === onlyRepo && downloading.path === only.path;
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
                          (only.installed ? (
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
                                : t("huggingFaceBrowser.downloading", {
                                    defaultValue: "Downloading…",
                                  })}
                            </span>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="me-1 h-7 shrink-0 px-2 text-xs"
                              data-testid={`${prefix}-repo-download`}
                              aria-label={t("huggingFaceBrowser.downloadVariant", {
                                repo: repo.id,
                                file: only.path,
                                defaultValue: "Download {{file}} from {{repo}}",
                              })}
                              title={only.path}
                              disabled={downloading !== null || busy !== null}
                              onClick={() =>
                                void download(
                                  { repo: onlyRepo, revision: repo.listing?.revision },
                                  only
                                )
                              }
                            >
                              <Download size={12} className="me-1" />
                              {t("transcription.huggingFace.download", {
                                defaultValue: "Download",
                              })}
                            </Button>
                          ))}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            <section
              aria-label={t("huggingFaceBrowser.detailsLabel", {
                defaultValue: "Repository files",
              })}
              className={cn("min-h-[14rem] overflow-y-auto", !listing && "hidden sm:block")}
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
                      {listing.repo}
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
                    <ul className="divide-y divide-border rounded-md border border-border">
                      {visibleFiles.map((file) => {
                        const slotName =
                          isWhisper && file.slot ? WHISPER_MODEL_INFO[file.slot]?.name : null;
                        const isDownloading =
                          downloading?.repo === listing.repo && downloading.path === file.path;
                        const highlighted = highlightPath === file.path;
                        const detail = [
                          slotName,
                          formatBytes(file.sizeBytes),
                          reasonText(file.reason),
                        ]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <li
                            key={file.path}
                            ref={highlighted ? highlightedRef : undefined}
                            data-highlighted={highlighted ? "true" : undefined}
                            className={cn(
                              "flex items-center gap-2 px-3 py-2 text-xs",
                              highlighted && "bg-primary/10"
                            )}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-mono text-foreground">
                                  {file.path}
                                </span>
                                <LanguageBadges languages={[file.language]} />
                              </div>
                              {detail && <p className="truncate text-muted-foreground">{detail}</p>}
                            </div>
                            {file.installed ? (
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
                                    : t("huggingFaceBrowser.downloading", {
                                        defaultValue: "Downloading…",
                                      })}
                                </span>
                                {isWhisper && api?.cancelWhisperDownload && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="h-6 px-1.5"
                                    data-testid={`${prefix}-cancel`}
                                    aria-label={t("transcription.huggingFace.cancel", {
                                      defaultValue: "Cancel",
                                    })}
                                    onClick={() => void api.cancelWhisperDownload?.()}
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
                          </li>
                        );
                      })}
                    </ul>
                  )}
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

          <div className="min-h-[2.25rem] border-t border-border px-5 py-2">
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
    </div>
  );
}
