import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LOCAL_MODELS_CHANGED_EVENT } from "../hooks/useModelDownload";
import { IMPORTED_LOCAL_PROVIDER_ID } from "../models/importedLocalModel";
import { clearMissingLocalModelSelections } from "../stores/settingsStore";
import type { HuggingFaceModelKind } from "../types/electron";
import { Trash2 } from "./icons";
import { Button } from "./ui/button";
import { ConfirmDialog } from "./ui/dialog";

export default function HubModelRemoveButton({
  kind,
  slot,
  expectedIdentity,
  label,
  onRemoved,
  onError,
}: {
  kind: HuggingFaceModelKind;
  slot: string;
  expectedIdentity?: string;
  label: string;
  onRemoved: () => void;
  onError: (message: string) => void;
}) {
  const { t } = useTranslation();
  const [confirm, setConfirm] = useState(false);
  const [removing, setRemoving] = useState(false);
  const api = window.electronAPI;
  if (kind === "language" ? !api?.modelDelete : !api?.accessibilityAction) return null;

  async function remove() {
    setConfirm(false);
    setRemoving(true);
    try {
      const result =
        kind === "language"
          ? await api.modelDelete(`${IMPORTED_LOCAL_PROVIDER_ID}:${slot}`)
          : await api.accessibilityAction?.(
              "model",
              kind === "whisper" ? "recognition" : kind,
              "remove",
              slot,
              ...(expectedIdentity ? [expectedIdentity] : [])
            );
      if (!result || result.error || ("success" in result && !result.success)) {
        throw new Error(result?.error || t("accessibility.removeModel.failed"));
      }
      if (kind === "whisper") {
        clearMissingLocalModelSelections((modelId) => modelId !== slot, "whisper");
      } else if (kind === "language") {
        clearMissingLocalModelSelections(
          (modelId) => modelId !== `${IMPORTED_LOCAL_PROVIDER_ID}:${slot}`
        );
      }
      window.dispatchEvent(new Event(LOCAL_MODELS_CHANGED_EVENT));
      onRemoved();
    } catch (error) {
      onError(error instanceof Error ? error.message : t("accessibility.removeModel.failed"));
    } finally {
      setRemoving(false);
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 shrink-0 px-2"
        disabled={removing}
        aria-label={t("accessibility.removeModel.named", { model: label })}
        onClick={() => setConfirm(true)}
      >
        <Trash2 size={13} aria-hidden="true" />
      </Button>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={t("accessibility.removeModel.title")}
        description={t(
          kind === "whisper"
            ? "accessibility.removeModel.sharedDescription"
            : "accessibility.removeModel.description",
          { name: label }
        )}
        confirmText={t("common.delete")}
        onConfirm={() => void remove()}
        variant="destructive"
      />
    </>
  );
}
