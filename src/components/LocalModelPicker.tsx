import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { LocalModelPolicyNotice } from "./ui/LocalModelPolicyNotice";
import { ProviderTabs } from "./ui/ProviderTabs";
import { DownloadProgressBar } from "./ui/DownloadProgressBar";
import { ConfirmDialog } from "./ui/dialog";
import ModelCardList, { type ModelCardOption } from "./ui/ModelCardList";
import { useDialogs } from "../hooks/useDialogs";
import { useModelDownload, type ModelType } from "../hooks/useModelDownload";
import { MODEL_PICKER_COLORS, type ColorScheme } from "../utils/modelPickerStyles";
import { getProviderIcon, isMonochromeProvider } from "../utils/providerIcons";
import { usePolicySnapshot } from "../hooks/usePolicy";
import { usePolicyStore } from "../stores/policyStore";
import { isLocalModelAllowedByPolicy, localModelRowRefusal } from "../stores/policyRules";
import { isListedModel } from "../models/legacyModels";

export interface LocalModel {
  id: string;
  name: string;
  size: string;
  sizeBytes?: number;
  description: string;
  descriptionKey?: string;
  specUrl?: string;
  isDownloaded?: boolean;
  downloaded?: boolean;
  recommended?: boolean;
  legacy?: boolean;
}

/** Provider id main reports for GGUF files the user imported or installed from the Hub. */
export const IMPORTED_LOCAL_PROVIDER_ID = "imported";

export function isImportedLocalModelId(modelId: string | null | undefined): boolean {
  return typeof modelId === "string" && modelId.startsWith(`${IMPORTED_LOCAL_PROVIDER_ID}:`);
}

type InventoryModel = {
  id: string;
  name?: string;
  size?: string;
  sizeBytes?: number;
  providerId?: string;
  isDownloaded?: boolean;
};

// Installed imported GGUFs only exist on disk, so the inventory is their catalog.
function importedModelsFrom(inventory: InventoryModel[]): LocalModel[] {
  return inventory
    .filter((m) => m.providerId === IMPORTED_LOCAL_PROVIDER_ID && m.isDownloaded && m.id)
    .map((m) => ({
      id: m.id,
      name: m.name || m.id.slice(IMPORTED_LOCAL_PROVIDER_ID.length + 1),
      size: m.size || "",
      sizeBytes: m.sizeBytes,
      description: "",
      isDownloaded: true,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

const importedModelsKey = (models: LocalModel[]) =>
  models.map((m) => `${m.id}\u0000${m.size}`).join("\n");

export interface LocalProvider {
  id: string;
  name: string;
  models: LocalModel[];
}

interface LocalModelPickerProps {
  providers: LocalProvider[];
  selectedModel: string;
  selectedProvider: string;
  onModelSelect: (modelId: string) => void;
  onProviderSelect: (providerId: string) => void;
  modelType: ModelType;
  colorScheme?: Exclude<ColorScheme, "blue">;
  className?: string;
  onDownloadComplete?: () => void;
}

export default function LocalModelPicker({
  providers,
  selectedModel,
  selectedProvider,
  onModelSelect,
  onProviderSelect,
  modelType,
  colorScheme = "purple",
  className = "",
  onDownloadComplete,
}: LocalModelPickerProps) {
  const { t } = useTranslation();
  const policy = usePolicySnapshot();
  const scope = modelType === "llm" ? "llm" : "transcription";
  const modelAllowed = (modelId: string): boolean =>
    isLocalModelAllowedByPolicy(policy, scope, modelId);
  const [downloadedModels, setDownloadedModels] = useState<Set<string>>(new Set());
  const [inventoryLoaded, setInventoryLoaded] = useState(false);
  const [importedModels, setImportedModels] = useState<LocalModel[]>([]);
  const loadDownloadedModelsRequestRef = useRef(0);

  // Imported GGUFs get their own tab after the catalog's providers (LLM pickers only).
  const pickerProviders = useMemo<LocalProvider[]>(() => {
    if (modelType !== "llm" || importedModels.length === 0) return providers;
    return [
      ...providers.filter((provider) => provider.id !== IMPORTED_LOCAL_PROVIDER_ID),
      {
        id: IMPORTED_LOCAL_PROVIDER_ID,
        name: t("localLanguageImport.providerName"),
        models: importedModels,
      },
    ];
  }, [providers, importedModels, modelType, t]);

  const knownModelIds = useMemo(
    () => new Set(pickerProviders.flatMap((provider) => provider.models.map((model) => model.id))),
    [pickerProviders]
  );

  const { confirmDialog, showConfirmDialog, hideConfirmDialog } = useDialogs();
  const styles = useMemo(() => MODEL_PICKER_COLORS[colorScheme], [colorScheme]);

  const loadDownloadedModels = useCallback(async () => {
    const requestId = ++loadDownloadedModelsRequestRef.current;

    try {
      let downloaded = new Set<string>();
      if (modelType === "whisper") {
        const result = await window.electronAPI?.listWhisperModels();
        if (!result?.success) return null;
        if (result?.success) {
          downloaded = new Set(
            result.models
              .filter((m: { downloaded?: boolean }) => m.downloaded)
              .map((m: { model: string }) => m.model)
          );
        }
      } else if (modelType === "parakeet") {
        const result = await window.electronAPI?.listParakeetModels();
        if (!result?.success) return null;
        if (result?.success) {
          downloaded = new Set(
            result.models
              .filter((m: { downloaded?: boolean }) => m.downloaded)
              .map((m: { model: string }) => m.model)
          );
        }
      } else {
        const result = await window.electronAPI?.modelGetAll?.();
        if (!Array.isArray(result)) return null;
        if (result && Array.isArray(result)) {
          downloaded = new Set(
            result
              .filter((m: { isDownloaded?: boolean }) => m.isDownloaded)
              .map((m: { id: string }) => m.id)
          );
          const imported = importedModelsFrom(result as InventoryModel[]);
          if (requestId === loadDownloadedModelsRequestRef.current) {
            // Keep the same array while nothing changed, so the ids derived from it stay stable.
            setImportedModels((prev) =>
              importedModelsKey(prev) === importedModelsKey(imported) ? prev : imported
            );
          }
        }
      }
      if (requestId === loadDownloadedModelsRequestRef.current) {
        setDownloadedModels(downloaded);
        setInventoryLoaded(true);
        return downloaded;
      }
      return null;
    } catch (error) {
      console.error("Failed to load downloaded models:", error);
      return null;
    }
  }, [modelType]);

  useEffect(() => {
    const initAndValidate = async () => {
      const downloaded = await loadDownloadedModels();
      // Only clear ids this picker owns — a foreign id (e.g. a cloud model)
      // must survive untouched.
      if (
        downloaded &&
        selectedModel &&
        isLocalModelAllowedByPolicy(usePolicyStore.getState(), scope, selectedModel) &&
        (knownModelIds.has(selectedModel) ||
          (modelType === "llm" && isImportedLocalModelId(selectedModel))) &&
        !downloaded.has(selectedModel)
      ) {
        onModelSelect("");
      }
    };
    initAndValidate();
  }, [loadDownloadedModels, selectedModel, onModelSelect, knownModelIds, scope, modelType]);

  const handleDownloadComplete = useCallback(async () => {
    await loadDownloadedModels();
    await onDownloadComplete?.();
  }, [loadDownloadedModels, onDownloadComplete]);

  const {
    downloads,
    downloadModel,
    deleteModel,
    isDownloadingModel,
    cancelDownload,
    isCancellingModel,
  } = useModelDownload({
    modelType,
    onDownloadComplete: handleDownloadComplete,
    onModelsCleared: loadDownloadedModels,
  });

  const allModels = useMemo(
    () => pickerProviders.flatMap((provider) => provider.models),
    [pickerProviders]
  );
  const selectionStateRef = useRef({ selectedModel, downloadedModels, knownModelIds });

  useEffect(() => {
    selectionStateRef.current = { selectedModel, downloadedModels, knownModelIds };
  }, [selectedModel, downloadedModels, knownModelIds]);

  const handleDownload = useCallback(
    (modelId: string) => {
      const selectedWhenStarted = selectionStateRef.current.selectedModel;

      downloadModel(modelId, (downloadedId) => {
        const {
          selectedModel: current,
          downloadedModels: downloaded,
          knownModelIds: known,
        } = selectionStateRef.current;
        if (
          current !== selectedWhenStarted ||
          !isLocalModelAllowedByPolicy(usePolicyStore.getState(), scope, downloadedId) ||
          (current && !isLocalModelAllowedByPolicy(usePolicyStore.getState(), scope, current))
        )
          return;

        const selectionGone = known.has(current) && !downloaded.has(current);
        if (!current || selectionGone) {
          onModelSelect(downloadedId);
        }
      });
    },
    [downloadModel, onModelSelect, scope]
  );

  const handleDelete = useCallback(
    (modelId: string) => {
      showConfirmDialog({
        title: t("transcription.deleteModel.title"),
        description: t("transcription.deleteModel.description"),
        onConfirm: () => deleteModel(modelId, loadDownloadedModels),
        variant: "destructive",
      });
    },
    [showConfirmDialog, deleteModel, loadDownloadedModels, t]
  );

  const activeModels = allModels.filter((model) => downloads[model.id]);
  const isModelDownloaded = (model: LocalModel) =>
    inventoryLoaded ? downloadedModels.has(model.id) : model.isDownloaded || model.downloaded;
  const listedProviders = pickerProviders.filter((provider) =>
    provider.models.some(
      (model) =>
        (modelAllowed(model.id) || isModelDownloaded(model)) &&
        isListedModel(model, model.id === selectedModel, isModelDownloaded(model))
    )
  );
  // A provider left with nothing to list (its selected legacy model was deleted)
  // opens on the first one that has models instead of an empty tab. A selection
  // commits its own provider, so browsing another tab never mismatches the pair.
  const displayedProviderId = listedProviders.some((p) => p.id === selectedProvider)
    ? selectedProvider
    : (listedProviders[0]?.id ?? selectedProvider);
  const currentProvider = pickerProviders.find((p) => p.id === displayedProviderId);
  const models = useMemo(() => currentProvider?.models || [], [currentProvider?.models]);

  return (
    <div className={className}>
      <ProviderTabs
        providers={listedProviders}
        selectedId={displayedProviderId}
        onSelect={onProviderSelect}
        colorScheme={colorScheme}
        wrap
      />

      {activeModels.length > 0 && (
        <div className="space-y-2">
          {activeModels.map((model) => {
            const status = downloads[model.id];
            return (
              <DownloadProgressBar
                key={model.id}
                modelName={model.name}
                progress={{
                  percentage: status.progress,
                  downloadedBytes: status.downloadedBytes,
                  totalBytes: status.totalBytes,
                }}
                isInstalling={status.phase === "installing"}
                isVerifying={status.phase === "verifying"}
              />
            );
          })}
        </div>
      )}

      <LocalModelPolicyNotice
        scope={scope}
        hasSupportedModel={allModels.some((model) => modelAllowed(model.id))}
      />
      <div className="mt-2">
        <h5 className={`${styles.header} mb-2`}>{t("common.availableModels")}</h5>

        <ModelCardList
          models={models
            .filter((model) => modelAllowed(model.id) || isModelDownloaded(model))
            .map((model): ModelCardOption => ({
              value: model.id,
              label: model.name,
              description: model.size,
              specUrl: model.specUrl,
              icon: getProviderIcon(displayedProviderId),
              invertInDark: isMonochromeProvider(displayedProviderId),
              recommended: model.recommended,
              legacy: model.legacy,
              policyBlocked: !modelAllowed(model.id),
              policyRefusal: localModelRowRefusal(usePolicyStore.getState(), scope),
              isDownloaded: isModelDownloaded(model),
              isDownloading: isDownloadingModel(model.id),
              isCancelling: isCancellingModel(model.id),
            }))}
          selectedModel={selectedModel}
          onModelSelect={(modelId) => {
            if (isLocalModelAllowedByPolicy(usePolicyStore.getState(), scope, modelId))
              onModelSelect(modelId);
          }}
          onDownload={handleDownload}
          onDelete={handleDelete}
          onCancelDownload={cancelDownload}
          colorScheme={colorScheme}
        />
      </div>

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
