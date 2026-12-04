import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { ConfirmDialog } from "./ui/dialog";
import { useDialogs } from "../hooks/useDialogs";
import { ModelCard, type ModelCardOption } from "./ui/ModelCardList";
import { ProviderTabs } from "./ui/ProviderTabs";
import { ProviderIcon } from "./ui/ProviderIcon";
import { openExternalLink } from "../utils/externalLinks";
import { SectionHeader } from "./ui/SettingsSection";
import { CircleAlert, Languages, Loader2, Mic, Upload } from "./icons";
import { cn } from "./lib/utils";

export type AccessibilityModel = {
  id: string;
  label: string;
  installed: boolean;
  attribution?: string;
  license?: string;
  sourceUrl?: string;
  sizeBytes?: number;
  sampleRate?: number;
  size?: string;
  description?: string;
  language?: string;
  provider?: string;
  recommended?: boolean;
  // Shared with dictation and the other local features: deleting it removes it there too.
  shared?: boolean;
};

export type AccessibilityModelKind = "recognition" | "translation" | "voice";

const OTHER_GROUP = "__other";
const LANGUAGE_KEYS: Record<string, string> = {
  fr: "french",
  en: "english",
  es: "spanish",
  pt: "portuguese",
};
const LANGUAGE_DEFAULTS: Record<string, string> = {
  french: "French",
  english: "English",
  spanish: "Spanish",
  portuguese: "Portuguese",
};

function formatModelSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1_000_000) return `${Math.max(1, Math.round(bytes / 1000))} KB`;
  if (bytes < 1_000_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

function baseName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

type Translate = ReturnType<typeof useTranslation>["t"];

export function languageName(t: Translate, code: string): string {
  const normalized = code.trim().toLowerCase();
  const key = LANGUAGE_KEYS[normalized.split(/[_-]/)[0]];
  if (key && /^[a-z]{2}([_-][a-z]{2})?$/.test(normalized))
    return t(`accessibility.${key}`, { defaultValue: LANGUAGE_DEFAULTS[key] });
  if (["multi", "multilingual", "auto", "all"].includes(normalized))
    return t("accessibility.multilingual", { defaultValue: "Multilingual" });
  return code.toUpperCase();
}

function groupLabel(t: Translate, group: string): string {
  if (group === OTHER_GROUP) return t("accessibility.otherModels", { defaultValue: "Other" });
  return languageName(t, group);
}

export function AccessibilityModelPicker({
  kind,
  title,
  models,
  selectedId,
  pending,
  loading = false,
  inventoryLoaded = !loading,
  importLabel,
  onSelect,
  onDownload,
  onRemove,
  onImport,
}: {
  kind: AccessibilityModelKind;
  title: string;
  models: AccessibilityModel[];
  selectedId: string;
  pending: string;
  loading?: boolean;
  inventoryLoaded?: boolean;
  importLabel: string;
  onSelect: (id: string) => void;
  onDownload: (id: string) => void;
  onRemove?: (id: string) => void;
  onImport: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { confirmDialog, showConfirmDialog, hideConfirmDialog } = useDialogs();
  const busy = !!pending;
  const downloading = pending === `download-${kind}`;

  const list = useMemo(() => {
    const valid = (Array.isArray(models) ? models : []).filter(
      (model): model is AccessibilityModel => !!model && typeof model.id === "string" && !!model.id
    );
    return valid;
  }, [models]);

  const groups = useMemo(() => {
    const map = new Map<string, AccessibilityModel[]>();
    for (const model of list) {
      const group = (kind === "recognition" ? model.provider : model.language) || OTHER_GROUP;
      map.set(group, [...(map.get(group) ?? []), model]);
    }
    return [...map.entries()].sort(([a], [b]) =>
      a === OTHER_GROUP ? 1 : b === OTHER_GROUP ? -1 : 0
    );
  }, [kind, list]);

  const selectedGroup =
    groups.find(([, items]) => items.some(({ id }) => id === selectedId))?.[0] ?? groups[0]?.[0];
  const [browsedGroup, setBrowsedGroup] = useState<string>();
  const activeGroup =
    browsedGroup && groups.some(([group]) => group === browsedGroup) ? browsedGroup : selectedGroup;
  const visible = groups.length > 1 ? (groups.find(([g]) => g === activeGroup)?.[1] ?? []) : list;
  const selected = list.find(({ id }) => id === selectedId);
  const selectedInstalled = Boolean(selected?.installed);
  const missingSelection = Boolean(inventoryLoaded && selectedId && !selectedInstalled);
  const missingSelectionName = selected?.label || (selectedId ? baseName(selectedId) : "");
  const sourceUrl = selected?.sourceUrl;

  const handleDownload = (id: string) => {
    if (!busy) onDownload(id);
  };
  const handleRemove = (id: string) => {
    const model = list.find((item) => item.id === id && item.installed);
    if (busy || !model || !onRemove) return;
    const name = model.label || baseName(model.id);
    showConfirmDialog({
      title: t("accessibility.removeModel.title", { defaultValue: "Delete model" }),
      description: model.shared
        ? t("accessibility.removeModel.sharedDescription", {
            name,
            defaultValue:
              "Delete {{name}}? It is also used by dictation and the other local features, so it will be removed for the whole app. You can download it again later.",
          })
        : t("accessibility.removeModel.description", {
            name,
            defaultValue: "Delete {{name}}? You can download or import it again later.",
          }),
      confirmText: t("common.delete"),
      variant: "destructive",
      onConfirm: () => onRemove(id),
    });
  };
  const handleSelect = (id: string) => {
    if (!busy && list.some((model) => model.id === id && model.installed)) onSelect(id);
  };

  return (
    <div>
      <SectionHeader
        title={title}
        description={t(`accessibility.${kind}Hint`, {
          defaultValue: t("accessibility.modelHint", {
            defaultValue: "Click a downloaded model to make it active.",
          }),
        })}
      />
      {groups.length > 1 && (
        <div className="mb-2">
          <ProviderTabs
            providers={groups.map(([group, items]) => ({
              id: group,
              name: kind === "recognition" && group !== OTHER_GROUP ? group : groupLabel(t, group),
              recommended: items.some((item) => item.recommended),
            }))}
            selectedId={activeGroup ?? ""}
            onSelect={setBrowsedGroup}
            renderIcon={(providerId) =>
              kind === "recognition" ? (
                providerId === OTHER_GROUP ? (
                  <Mic size={14} aria-hidden="true" />
                ) : (
                  <span aria-hidden="true">
                    <ProviderIcon provider={providerId.toLowerCase()} className="size-4 shrink-0" />
                  </span>
                )
              ) : (
                <Languages size={12} aria-hidden="true" />
              )
            }
            wrap
          />
        </div>
      )}
      {pending === `remove-${kind}` && (
        <p
          role="status"
          className="mb-2 flex items-center gap-2 rounded-md bg-primary/8 px-2.5 py-2 text-xs font-medium text-foreground"
        >
          <Loader2 size={13} className="animate-spin text-primary" aria-hidden="true" />
          {t("accessibility.removing", { defaultValue: "Deleting the model…" })}
        </p>
      )}
      {downloading && (
        <p
          role="status"
          className="mb-2 flex items-center gap-2 rounded-md bg-primary/8 px-2.5 py-2 text-xs font-medium text-foreground"
        >
          <Loader2 size={13} className="animate-spin text-primary" aria-hidden="true" />
          {t("accessibility.downloading")}
        </p>
      )}
      {missingSelection && (
        <div
          role="status"
          data-testid={`accessibility-missing-${kind}`}
          className="mb-2 flex items-start gap-2 rounded-md border border-warning/35 bg-warning/8 px-2.5 py-2 text-xs text-foreground"
        >
          <CircleAlert size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          <p className="min-w-0 leading-snug">
            {selected
              ? t("accessibility.activeNotInstalled", {
                  name: missingSelectionName,
                  defaultValue:
                    "Selected preference ({{name}}) is not installed and requires download.",
                })
              : t("accessibility.selectedMissing", {
                  name: missingSelectionName,
                  defaultValue:
                    "Selected preference ({{name}}) is not installed and requires download or import.",
                })}
          </p>
        </div>
      )}
      <h5 className="mb-2 text-xs font-medium text-foreground tracking-tight">
        {t("common.availableModels")}
      </h5>
      {visible.length ? (
        <div className="space-y-0.5">
          {visible.map((model) => {
            const size =
              formatModelSize(model.sizeBytes) ||
              (typeof model.size === "string" ? model.size : "");
            const language =
              kind === "recognition" && model.language && model.language !== "multi"
                ? languageName(t, model.language)
                : "";
            const sampleRate =
              kind === "voice" && typeof model.sampleRate === "number" && model.sampleRate > 0
                ? t("accessibility.voiceSampleRate", {
                    rate: new Intl.NumberFormat(i18n?.language).format(model.sampleRate / 1000),
                    defaultValue: "{{rate}} kHz",
                  })
                : "";
            const card: ModelCardOption = {
              value: model.id,
              label: model.label || baseName(model.id),
              description:
                [size, language, sampleRate].filter(Boolean).join(" · ") ||
                (typeof model.description === "string" ? model.description : undefined),
              recommended: model.recommended,
              isDownloaded: model.installed,
            };
            // Only an installed model can be active; a saved-but-absent preference stays
            // downloadable without showing "Active" alongside "Download".
            const isActive = model.id === selectedId && model.installed;
            const isSavedAbsent = model.id === selectedId && !model.installed;
            return (
              <div
                key={model.id}
                data-model-id={model.id}
                data-saved-preference={isSavedAbsent ? "true" : undefined}
                className={cn(
                  busy && "pointer-events-none opacity-70",
                  isSavedAbsent && "rounded-md ring-1 ring-warning/40"
                )}
              >
                <ModelCard
                  model={card}
                  isSelected={isActive}
                  onSelect={handleSelect}
                  truncateDescription={!model.sizeBytes && !model.size && !!model.description}
                  // Local mode: download while missing, delete once installed.
                  onDownload={handleDownload}
                  onDelete={onRemove ? handleRemove : undefined}
                />
              </div>
            );
          })}
        </div>
      ) : loading ? (
        <p role="status" className="py-2 text-sm text-muted-foreground">
          {t("common.loading")}
        </p>
      ) : inventoryLoaded ? (
        <p className="py-2 text-sm text-muted-foreground">{t("models.noneAvailable")}</p>
      ) : null}
      {selected?.attribution && (
        <p className="mt-2 text-xs text-muted-foreground">
          {[selected.attribution, selected.license].filter(Boolean).join(" · ")}
        </p>
      )}
      {sourceUrl && (
        <button
          type="button"
          className="mt-2 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
          onClick={() => openExternalLink(sourceUrl)}
        >
          {t("accessibility.voiceSource", { defaultValue: "Voice credits and license" })}
        </button>
      )}
      <Button size="sm" variant="outline" className="mt-3" disabled={busy} onClick={onImport}>
        <Upload size={12} className="me-1.5" aria-hidden="true" />
        {importLabel}
      </Button>
      <ConfirmDialog
        open={confirmDialog.open}
        onOpenChange={(open) => !open && hideConfirmDialog()}
        title={confirmDialog.title}
        description={confirmDialog.description}
        confirmText={confirmDialog.confirmText}
        cancelText={confirmDialog.cancelText}
        onConfirm={confirmDialog.onConfirm}
        variant={confirmDialog.variant}
      />
    </div>
  );
}
