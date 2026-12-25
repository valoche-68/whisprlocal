import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IMPORT_FORMATS } from "../../helpers/importers/catalog.js";
import type {
  LocalImportCounts,
  LocalImportFailure,
  LocalImportPreview,
} from "../../types/electron";
import {
  folderContainerKey,
  loadContainerNotes,
  loadFolders,
  loadSpaces,
  useNotesByContainer,
} from "../../stores/noteStore";
import { SettingsSection, SettingsPanel, SettingsPanelRow } from "../ui/SettingsSection";
import { Button } from "../ui/button";
import { Loader2 } from "../icons";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/dialog";

export default function LocalImportSection({
  showAlertDialog,
}: {
  showAlertDialog: (options: { title: string; description?: string }) => void;
}) {
  const { t } = useTranslation();
  const loaded = useNotesByContainer();
  const [source, setSource] = useState("generic");
  const [result, setResult] = useState<LocalImportPreview | LocalImportCounts | null>(null);
  const [busy, setBusy] = useState(false);
  const pendingToken = useRef<string | null>(null);
  const mounted = useRef(false);
  const inFlight = useRef(false);
  const format = IMPORT_FORMATS.find((format) => format.id === source)!;
  const preview = result && "token" in result ? result : null;
  const hasNew = result && result.notes + result.dictionary + result.snippets > 0;
  const label = format.name || t("settings.localImport.generic");

  function cancel() {
    const token = pendingToken.current;
    pendingToken.current = null;
    if (token) void window.electronAPI.localImportCancel(token).catch(() => {});
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancel();
    };
  }, []);

  function fail(error: LocalImportFailure["error"] = "failed") {
    cancel();
    if (!mounted.current) return;
    setResult(null);
    showAlertDialog({
      title: t("settings.granolaImport.error.title"),
      description: t(`settings.localImport.${error}`),
    });
  }

  async function run() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      if (!preview) {
        const response = await window.electronAPI.localImportPreview(source);
        if ("canceled" in response) return;
        if ("error" in response) return fail(response.error);
        pendingToken.current = response.token;
        if (!mounted.current) return cancel();
        setResult(response);
      } else {
        const response = await window.electronAPI.localImportCommit(preview.token);
        if ("error" in response) return fail(response.error);
        pendingToken.current = null;
        if (response.notes) {
          // Refresh imported folders without replacing the open note or selection.
          void Promise.allSettled([
            loadSpaces(),
            loadFolders(),
            ...response.folderIds
              .map(folderContainerKey)
              .filter((key) => loaded[key])
              .map((key) => loadContainerNotes(key)),
          ]);
        }
        if (mounted.current) setResult(response);
      }
    } catch {
      fail();
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function close() {
    if (inFlight.current) return;
    cancel();
    setResult(null);
  }

  return (
    <SettingsSection
      title={t("settings.localImport.title")}
      description={t("settings.localImport.description")}
    >
      <SettingsPanel>
        <SettingsPanelRow>
          <div className="flex flex-wrap items-center gap-3">
            <label className="min-w-0 flex-1 basis-52">
              <span className="sr-only">{t("settings.localImport.format")}</span>
              <select
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
                value={source}
                disabled={busy}
                onChange={(event) => setSource(event.target.value)}
              >
                {IMPORT_FORMATS.map(({ id, name }) => (
                  <option value={id} key={id}>
                    {name || t("settings.localImport.generic")}
                  </option>
                ))}
              </select>
              <span className="mt-1 block text-[11px] text-muted-foreground" dir="ltr">
                {format.extensions.join(" · ").toUpperCase()}
              </span>
            </label>
            <Button
              variant="outline"
              size="sm"
              className="h-7 text-xs"
              disabled={busy}
              onClick={run}
            >
              {busy && !preview && <Loader2 className="size-3 animate-spin" />}
              {t("settings.localImport.choose")}
            </Button>
          </div>
        </SettingsPanelRow>
      </SettingsPanel>
      <Dialog
        open={!!result}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        {result && (
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>
                {t(preview ? "settings.localImport.preview" : "settings.localImport.done")}
              </DialogTitle>
              <DialogDescription>
                {hasNew ? label : t("settings.localImport.nothing")}
              </DialogDescription>
            </DialogHeader>
            <dl className="space-y-1 text-sm">
              {(["notes", "dictionary", "snippets"] as const).map((field) => (
                <div className="flex justify-between gap-3" key={field}>
                  <dt>{t(`settings.localImport.${field}`)}</dt>
                  <dd className="tabular-nums">{result[field]}</dd>
                </div>
              ))}
            </dl>
            {preview && preview.samples.length > 0 && (
              <ul className="max-h-36 overflow-y-auto space-y-1 text-xs text-muted-foreground">
                {preview.samples.map((text, index) => (
                  <li className="truncate" dir="auto" key={index}>
                    {text}
                  </li>
                ))}
              </ul>
            )}
            {result.skipped > 0 && (
              <p className="text-xs text-muted-foreground">
                {t("settings.localImport.skipped", { count: result.skipped })}
              </p>
            )}
            {preview && preview.warnings > 0 && (
              <p className="text-xs">
                {t("settings.localImport.warnings", { count: preview.warnings })}
              </p>
            )}
            <DialogFooter>
              <Button size="sm" variant="outline" disabled={busy} onClick={close}>
                {t(preview && hasNew ? "common.cancel" : "common.close")}
              </Button>
              {preview && hasNew && (
                <Button size="sm" disabled={busy} onClick={run}>
                  {busy && <Loader2 className="size-3 animate-spin" />}
                  {t("settings.localImport.confirm")}
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </SettingsSection>
  );
}
