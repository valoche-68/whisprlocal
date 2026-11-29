import { useState } from "react";
import { useTranslation } from "react-i18next";
import { usePolicySnapshot } from "../../hooks/usePolicy";
import { LOCAL_MODELS_CHANGED_EVENT } from "../../hooks/useModelDownload";
import { IMPORTED_LOCAL_PROVIDER_ID } from "../../models/importedLocalModel";
import { isLocalModelAllowedByPolicy } from "../../stores/policyRules";
import { Button } from "../ui/button";
import { Upload } from "../icons";
import HuggingFaceWhisperBrowser from "../HuggingFaceWhisperBrowser";

type LanguageModelImportResult = {
  success: boolean;
  model?: string;
  fileName?: string;
  canceled?: boolean;
  code?: string;
  error?: string;
};

const notifyLocalModelsChanged = () => window.dispatchEvent(new Event(LOCAL_MODELS_CHANGED_EVENT));

function languageImportErrorMessage(
  t: ReturnType<typeof useTranslation>["t"],
  result: Pick<LanguageModelImportResult, "code" | "error" | "fileName">
): string {
  switch (result.code) {
    case "ALREADY_INSTALLED":
      return t("localLanguageImport.errors.alreadyInstalled");
    case "INVALID_MODEL":
      return t("localLanguageImport.errors.invalidModel");
    default:
      return t("localLanguageImport.errors.generic", {
        error: result.error || result.code || "",
      });
  }
}

/**
 * Import a GGUF from disk or install one from the Hub. Neither changes the selection: the
 * picker re-reads the inventory on LOCAL_MODELS_CHANGED_EVENT (the Hub browser fires it for
 * the "language" kind itself) and lists the new file.
 */
export default function LocalLanguageModels() {
  const { t } = useTranslation();
  const [importing, setImporting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "error" | "success"; message: string } | null>(
    null
  );
  const importApi = window.electronAPI?.importLanguageModel;
  const policy = usePolicySnapshot();
  if (!isLocalModelAllowedByPolicy(policy, "llm", `${IMPORTED_LOCAL_PROVIDER_ID}:model.gguf`))
    return null;

  const handleImport = async () => {
    if (importing || !importApi) return;
    setImporting(true);
    setFeedback(null);
    try {
      const result = await importApi();
      if (!result || result.canceled) return;
      if (result.success && result.model) {
        notifyLocalModelsChanged();
        setFeedback({
          kind: "success",
          message: t("localLanguageImport.success", {
            fileName: result.fileName || result.model,
          }),
        });
        return;
      }
      setFeedback({ kind: "error", message: languageImportErrorMessage(t, result) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setFeedback({ kind: "error", message: languageImportErrorMessage(t, { error: message }) });
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="space-y-3">
      {importApi && (
        <div
          data-testid="language-gguf-import"
          className="rounded-md border border-border bg-surface-1 p-2.5 space-y-2"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-medium text-foreground">
                {t("localLanguageImport.title")}
              </p>
              <p className="text-xs leading-snug text-muted-foreground">
                {t("localLanguageImport.description")}
              </p>
            </div>
            <Button
              type="button"
              onClick={() => void handleImport()}
              disabled={importing}
              size="sm"
              variant="outline"
              className="h-8 shrink-0 px-3 text-xs"
            >
              <Upload size={12} className="me-1.5" />
              {importing ? t("localLanguageImport.importing") : t("localLanguageImport.button")}
            </Button>
          </div>
          {feedback && (
            <p
              role={feedback.kind === "error" ? "alert" : "status"}
              className={`text-xs leading-snug ${
                feedback.kind === "error" ? "text-destructive" : "text-success"
              }`}
            >
              {feedback.message}
            </p>
          )}
        </div>
      )}
      <HuggingFaceWhisperBrowser kind="language" testIdPrefix="hf-language" />
    </div>
  );
}
