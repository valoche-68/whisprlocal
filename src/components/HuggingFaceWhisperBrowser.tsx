import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Download, ExternalLink, Search, Check, X } from "./icons";
import { LOCAL_MODELS_CHANGED_EVENT } from "../hooks/useModelDownload";
import { WHISPER_MODEL_INFO } from "../models/ModelRegistry";
import { LOCAL_MODEL_REFUSAL_MESSAGE_KEYS } from "../stores/policyRules";
import { openExternalLink } from "../utils/externalLinks";
import type {
  HuggingFaceWhisperFile,
  HuggingFaceWhisperFilesResult,
  HuggingFaceWhisperRepo,
} from "../types/electron";

export interface HuggingFaceWhisperBrowserProps {
  /** Called after a file is installed into its Whisper slot. Selection is never changed here. */
  onInstalled?: (modelId: string) => void;
  className?: string;
  /** Prefix for data-testid values, so two mounted browsers stay distinguishable. */
  testIdPrefix?: string;
}

function formatBytes(bytes: number | null): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.round(bytes / 1e6)} MB`;
}

// Public Hugging Face discovery for whisper.cpp GGML models. Read-only Hub metadata, no
// account; the main process decides what can be installed and where it goes.
export default function HuggingFaceWhisperBrowser({
  onInstalled,
  className,
  testIdPrefix = "hf-whisper",
}: HuggingFaceWhisperBrowserProps) {
  const { t } = useTranslation();
  const api = typeof window !== "undefined" ? window.electronAPI : undefined;
  const [query, setQuery] = useState("");
  const [repos, setRepos] = useState<HuggingFaceWhisperRepo[] | null>(null);
  const [listing, setListing] = useState<HuggingFaceWhisperFilesResult | null>(null);
  const [busy, setBusy] = useState<"search" | "list" | null>(null);
  const [downloading, setDownloading] = useState<{ path: string; percentage: number } | null>(null);
  const [message, setMessage] = useState<{ kind: "error" | "success"; text: string } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const describeError = useCallback(
    (code?: string, reason?: string, fallback?: string) => {
      const policyKey = (LOCAL_MODEL_REFUSAL_MESSAGE_KEYS as Record<string, string>)[code ?? ""];
      if (policyKey) return t(policyKey);
      switch (code) {
        case "ALREADY_INSTALLED":
          return t("transcription.huggingFace.errors.alreadyInstalled", {
            defaultValue: "This Whisper model is already installed.",
          });
        case "DOWNLOAD_IN_PROGRESS":
        case "IMPORT_IN_PROGRESS":
          return t("transcription.whisperImport.errors.inProgress", {
            defaultValue: "A download or import for this Whisper model is already in progress.",
          });
        case "DOWNLOAD_CANCELLED":
          return t("transcription.huggingFace.errors.cancelled", {
            defaultValue: "Download cancelled.",
          });
        case "UNSUPPORTED_WHISPER_VARIANT":
        case "INVALID_MODEL":
        case "SIZE_MISMATCH":
          return (
            reasonText(reason) ||
            t("transcription.huggingFace.errors.unsupported", {
              defaultValue: "This file is not one of the supported local Whisper models.",
            })
          );
        case "REPO_UNAVAILABLE":
          return t("transcription.huggingFace.errors.repoUnavailable", {
            defaultValue: "This repository is not publicly available without an account.",
          });
        case "NETWORK_POLICY":
          return t("transcription.huggingFace.errors.networkPolicy", {
            defaultValue: "The network policy blocked this request.",
          });
        default:
          return t("transcription.huggingFace.errors.generic", {
            error: fallback || code || "",
            defaultValue: "Hugging Face request failed: {{error}}",
          });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reasonText only reads t
    [t]
  );

  function reasonText(reason?: string | null): string {
    switch (reason) {
      case "english-only":
        return t("transcription.huggingFace.reasons.englishOnly", {
          defaultValue: "English-only (.en) model — not supported",
        });
      case "quantization":
        return t("transcription.huggingFace.reasons.quantization", {
          defaultValue: "Quantization not supported",
        });
      case "variant":
        return t("transcription.huggingFace.reasons.variant", {
          defaultValue: "Not a supported Whisper size",
        });
      case "unverifiable":
        return t("transcription.huggingFace.reasons.unverifiable", {
          defaultValue: "No checksum published — import it manually",
        });
      case "untrusted":
        return t("transcription.huggingFace.reasons.untrusted", {
          defaultValue: "Unverified publisher — download it yourself and use Import",
        });
      case "format":
        return t("transcription.huggingFace.reasons.format", {
          defaultValue: "Not a whisper.cpp GGML (.bin) file",
        });
      default:
        return "";
    }
  }

  const openRepo = useCallback(
    async (repoId: string) => {
      const listApi = api?.listHuggingFaceWhisperFiles;
      if (!listApi) return;
      setBusy("list");
      setMessage(null);
      try {
        const result = await listApi(repoId);
        if (!mounted.current) return;
        if (result?.success) setListing(result);
        else {
          setListing(null);
          setMessage({
            kind: "error",
            text: describeError(result?.code, undefined, result?.error),
          });
        }
      } finally {
        if (mounted.current) setBusy(null);
      }
    },
    [api, describeError]
  );

  const runSearch = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      const searchApi = api?.searchHuggingFaceWhisper;
      if (!searchApi) return;
      setBusy("search");
      setMessage(null);
      setListing(null);
      try {
        const result = await searchApi(query);
        if (!mounted.current) return;
        if (result?.success) setRepos(result.repos ?? []);
        else
          setMessage({
            kind: "error",
            text: describeError(result?.code, undefined, result?.error),
          });
      } finally {
        if (mounted.current) setBusy(null);
      }
    },
    [api, describeError, query]
  );

  useEffect(() => {
    if (!downloading || !api?.onWhisperDownloadProgress) return;
    return api.onWhisperDownloadProgress((_event, data) => {
      if (data?.type === "progress" && typeof data.percentage === "number") {
        setDownloading((current) =>
          current ? { ...current, percentage: data.percentage ?? current.percentage } : current
        );
      }
    });
    // Subscribe once per download, not per progress tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, downloading?.path]);

  const download = useCallback(
    async (file: HuggingFaceWhisperFile) => {
      const downloadApi = api?.downloadHuggingFaceWhisperFile;
      if (!downloadApi || !listing?.repo || downloading) return;
      setDownloading({ path: file.path, percentage: 0 });
      setMessage(null);
      try {
        const result = await downloadApi({ repo: listing.repo, path: file.path });
        if (!mounted.current) return;
        if (result?.success && result.model) {
          window.dispatchEvent(new Event(LOCAL_MODELS_CHANGED_EVENT));
          const name = WHISPER_MODEL_INFO[result.model]?.name || result.model;
          setMessage({
            kind: "success",
            text: t("transcription.huggingFace.installed", {
              model: name,
              defaultValue:
                "Installed {{model}}. Your current selection was kept — click the model above to use it.",
            }),
          });
          setListing((current) =>
            current
              ? {
                  ...current,
                  files: current.files?.map((entry) =>
                    entry.slot === result.model ? { ...entry, installed: true } : entry
                  ),
                }
              : current
          );
          onInstalled?.(result.model);
        } else {
          setMessage({
            kind: "error",
            text: describeError(result?.code, result?.reason, result?.error),
          });
        }
      } finally {
        if (mounted.current) setDownloading(null);
      }
    },
    [api, describeError, downloading, listing?.repo, onInstalled, t]
  );

  if (!api?.searchHuggingFaceWhisper || !api?.listHuggingFaceWhisperFiles) return null;

  const visibleFiles = listing?.files ?? [];

  return (
    <div
      data-testid={`${testIdPrefix}-browser`}
      className={`rounded-md border border-border bg-surface-1 p-2.5 space-y-2 ${className ?? ""}`}
    >
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-foreground">
          {t("transcription.huggingFace.title", { defaultValue: "Find on Hugging Face" })}
        </p>
        <p className="text-xs leading-snug text-muted-foreground">
          {t("transcription.huggingFace.description", {
            defaultValue:
              "Public whisper.cpp GGML (.bin) models, no account needed. Each file is checked and installed into the Whisper model it really is.",
          })}
        </p>
      </div>

      <form className="flex gap-2" onSubmit={(event) => void runSearch(event)}>
        <Input
          data-testid={`${testIdPrefix}-query`}
          value={query}
          maxLength={80}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("transcription.huggingFace.placeholder", {
            defaultValue: "Search (leave empty for recommended)",
          })}
          aria-label={t("transcription.huggingFace.searchLabel", {
            defaultValue: "Search Hugging Face",
          })}
          className="h-8 text-xs"
        />
        <Button
          type="submit"
          data-testid={`${testIdPrefix}-search`}
          size="sm"
          variant="outline"
          className="h-8 shrink-0 px-3 text-xs"
          disabled={busy !== null}
        >
          <Search size={12} className="me-1.5" />
          {t("transcription.huggingFace.search", { defaultValue: "Search" })}
        </Button>
      </form>

      {repos && !listing && (
        <ul className="space-y-1" data-testid={`${testIdPrefix}-repos`}>
          {repos.length === 0 && (
            <li className="text-xs text-muted-foreground">
              {t("transcription.huggingFace.noResults", { defaultValue: "No repositories found." })}
            </li>
          )}
          {repos.map((repo) => (
            <li key={repo.id} className="flex items-center gap-2">
              <button
                type="button"
                className="min-w-0 flex-1 truncate text-start text-xs text-foreground hover:underline"
                onClick={() => void openRepo(repo.id)}
                disabled={busy !== null}
              >
                {repo.id}
              </button>
              {repo.trusted && (
                <span className="shrink-0 text-[10px] text-success">
                  {t("transcription.huggingFace.trusted", { defaultValue: "Trusted publisher" })}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {listing && (
        <div className="space-y-1.5" data-testid={`${testIdPrefix}-files`}>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="text-xs text-muted-foreground hover:underline"
              onClick={() => setListing(null)}
            >
              {t("transcription.huggingFace.back", { defaultValue: "← Results" })}
            </button>
            <span className="min-w-0 flex-1 truncate text-xs font-medium">{listing.repo}</span>
            {listing.url && (
              <button
                type="button"
                className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground hover:underline"
                onClick={() => openExternalLink(listing.url as string)}
              >
                <ExternalLink size={11} />
                {t("transcription.huggingFace.openHub", { defaultValue: "Open on Hugging Face" })}
              </button>
            )}
          </div>
          {visibleFiles.length === 0 && (
            <p className="text-xs text-muted-foreground">
              {t("transcription.huggingFace.noFiles", {
                defaultValue: "No whisper.cpp GGML (.bin) files in this repository.",
              })}
            </p>
          )}
          <ul className="max-h-56 space-y-1 overflow-y-auto">
            {visibleFiles.map((file) => {
              const slotName = file.slot ? WHISPER_MODEL_INFO[file.slot]?.name : null;
              const isDownloading = downloading?.path === file.path;
              return (
                <li key={file.path} className="flex items-center gap-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-foreground">{file.path}</p>
                    <p className="truncate text-muted-foreground">
                      {[slotName, formatBytes(file.sizeBytes), reasonText(file.reason)]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  {file.installed ? (
                    <span className="inline-flex shrink-0 items-center gap-1 text-success">
                      <Check size={12} />
                      {t("transcription.huggingFace.installedBadge", { defaultValue: "Installed" })}
                    </span>
                  ) : isDownloading ? (
                    <span className="inline-flex shrink-0 items-center gap-1.5">
                      <span>{downloading?.percentage ?? 0}%</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="h-6 px-1.5"
                        aria-label={t("transcription.huggingFace.cancel", {
                          defaultValue: "Cancel",
                        })}
                        onClick={() => void api?.cancelWhisperDownload?.()}
                      >
                        <X size={12} />
                      </Button>
                    </span>
                  ) : file.downloadable ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 px-2 text-xs"
                      data-testid={`${testIdPrefix}-download`}
                      disabled={downloading !== null}
                      onClick={() => void download(file)}
                    >
                      <Download size={12} className="me-1" />
                      {t("transcription.huggingFace.download", { defaultValue: "Download" })}
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
          {(listing.ggufCount ?? 0) > 0 && (
            <p className="text-xs leading-snug text-muted-foreground/80">
              {t("transcription.huggingFace.ggufNote", {
                count: listing.ggufCount,
                defaultValue:
                  "{{count}} GGUF file(s) hidden: GGUF is for local LLM / translation models, not Whisper.",
              })}
            </p>
          )}
        </div>
      )}

      {message && (
        <p
          role={message.kind === "error" ? "alert" : "status"}
          className={`text-xs leading-snug ${message.kind === "error" ? "text-destructive" : "text-success"}`}
        >
          {message.text}
        </p>
      )}
    </div>
  );
}
