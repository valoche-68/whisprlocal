import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ArrowUpDown } from "./icons";
import { LOCAL_MODELS_CHANGED_EVENT } from "../hooks/useModelDownload";
import { clearMissingLocalModelSelections } from "../stores/settingsStore";
import { formatHotkeyLabel } from "../utils/hotkeys";
import { Button } from "./ui/button";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "./ui/SettingsSection";
import { Textarea } from "./ui/textarea";
import { Toggle } from "./ui/toggle";
import HuggingFaceWhisperBrowser from "./HuggingFaceWhisperBrowser";
import {
  AccessibilityModelPicker,
  languageName,
  type AccessibilityModel,
  type AccessibilityModelKind,
} from "./LocalAccessibilityModels";

type LocalStatus = {
  captions: string;
  speech: string;
  lines: string[];
  captionError: string;
  speechError: string;
};

type Preferences = {
  captionsEnabled: boolean;
  speechEnabled: boolean;
  recognition: string;
  audioOutput: string;
  translator: string;
  voice: string;
  captionSource: string;
  captionTarget: string;
  speechSource: string;
  speechTarget: string;
  shortcut: string;
};

type Snapshot = { settings: Preferences; state: LocalStatus; shortcutAvailable: boolean };
type Model = AccessibilityModel;
type ModelLists = {
  recognition?: Model[];
  translation?: Model[];
  voices?: Model[];
  audioOutputs?: string[];
  engine?: { installed: boolean };
};

const LANGUAGES = ["fr", "en", "es", "pt"] as const;

type Surface = "captions" | "speech";

export type AccessibilityAPI = {
  accessibilityAction?: (
    action: string,
    ...args: unknown[]
  ) => Promise<{ data?: unknown; error?: string }>;
  onAccessibilityStatus?: (
    callback: (status: LocalStatus, settings: Preferences, shortcutAvailable: boolean) => void
  ) => () => void;
  captionOverlay?: (command: "shape" | "drag-start" | "drag-end", textHeight?: number) => void;
};

async function request<T>(action: string, ...args: unknown[]): Promise<T> {
  const response = await window.electronAPI?.accessibilityAction?.(action, ...args);
  if (!response) throw new Error("Local accessibility is unavailable.");
  if (response.error) throw new Error(response.error);
  return response.data as T;
}

const inputClass =
  "min-h-9 w-full rounded-md border border-border bg-background px-2.5 text-sm text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="grid gap-1.5 text-sm font-medium">
      {label}
      {children}
    </label>
  );
}

export function LiveCaptionOverlay() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<LocalStatus>();
  const textRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const remove = window.electronAPI?.onAccessibilityStatus?.(setStatus);
    let active = true;
    void request<Snapshot>("get")
      .then((data) => {
        if (active) setStatus((current) => current ?? data.state);
      })
      .catch(() => {});
    return () => {
      active = false;
      remove?.();
    };
  }, []);

  const visible = status?.captions !== "idle";
  useEffect(() => {
    const text = textRef.current;
    if (!visible || !text) return;
    const updateShape = () => {
      window.electronAPI?.captionOverlay?.("shape", text.getBoundingClientRect().height);
    };
    updateShape();
    const observer = new ResizeObserver(updateShape);
    observer.observe(text);
    return () => observer.disconnect();
  }, [visible]);

  if (!visible) return null;
  return (
    <div className="live-caption-surface fixed inset-0 flex items-end justify-center p-2">
      <div
        ref={textRef}
        className="relative max-h-[116px] w-full overflow-hidden rounded-xl bg-neutral-950/90 px-12 py-3 text-center text-lg leading-snug text-white"
      >
        <button
          type="button"
          tabIndex={-1}
          title={t("accessibility.moveCaptions")}
          aria-label={t("accessibility.moveCaptions")}
          className="absolute right-1.5 top-1.5 grid h-7 w-8 touch-none cursor-grab place-items-center rounded-md text-white/75 hover:bg-white/10 hover:text-white active:cursor-grabbing"
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            window.electronAPI?.captionOverlay?.("drag-start");
          }}
          onLostPointerCapture={() => window.electronAPI?.captionOverlay?.("drag-end")}
        >
          <ArrowUpDown aria-hidden="true" size={15} />
        </button>
        <div aria-live="polite">
          {status?.lines.length
            ? status.lines.map((line, i) => (
                <div className="line-clamp-2 break-words" key={i}>
                  {line}
                </div>
              ))
            : t("accessibility.waiting")}
        </div>
      </div>
    </div>
  );
}

export default function LocalAccessibility({
  mode,
  settingsOnly = false,
  onOpenSettings,
}: {
  mode: Surface;
  settingsOnly?: boolean;
  onOpenSettings?: () => void;
}) {
  const { t } = useTranslation();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [modelLists, setModels] = useState<ModelLists>();
  const [modelsSettled, setModelsSettled] = useState(false);
  const [error, setError] = useState("");
  const [modelsError, setModelsError] = useState("");
  const [pending, setPending] = useState("");
  const [text, setText] = useState("");
  const captions = mode === "captions";
  const snapshotRef = useRef<Snapshot | undefined>(undefined);
  snapshotRef.current = snapshot;
  const mountedRef = useRef(true);
  const modelsRequestRef = useRef(0);
  const suppressSelfModelEventRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      modelsRequestRef.current += 1;
    };
  }, []);

  const fetchModels = useCallback(async (): Promise<ModelLists | undefined> => {
    const requestId = ++modelsRequestRef.current;
    try {
      const data = await request<ModelLists>("models");
      if (mountedRef.current && requestId === modelsRequestRef.current) {
        setModels(data);
        setModelsError("");
        setModelsSettled(true);
      }
      return data;
    } catch (reason) {
      if (mountedRef.current && requestId === modelsRequestRef.current) {
        setModelsSettled(true);
        throw reason;
      }
      return undefined;
    }
  }, []);

  const refreshModels = useCallback(() => {
    void fetchModels().catch((reason) => {
      if (mountedRef.current) {
        setModelsError(reason instanceof Error ? reason.message : String(reason));
      }
    });
  }, [fetchModels]);

  const notifySharedModelsChanged = useCallback(() => {
    suppressSelfModelEventRef.current = true;
    try {
      window.dispatchEvent(new Event(LOCAL_MODELS_CHANGED_EVENT));
    } finally {
      suppressSelfModelEventRef.current = false;
    }
  }, []);

  useEffect(() => {
    let active = true;
    let receivedStatus = false;
    const remove = window.electronAPI?.onAccessibilityStatus?.(
      (state, settings, shortcutAvailable) => {
        if (!active) return;
        receivedStatus = true;
        const previous = snapshotRef.current;
        if (
          !previous ||
          (captions
            ? !previous.settings.captionsEnabled && settings.captionsEnabled
            : !previous.settings.speechEnabled && settings.speechEnabled)
        )
          setError("");
        setSnapshot({ state, settings, shortcutAvailable });
      }
    );
    request<Snapshot>("get")
      .then((data) => {
        if (active && !receivedStatus) setSnapshot(data);
      })
      .catch((reason) => {
        if (active && !receivedStatus) setError(reason.message);
      });
    const handleModelsChanged = () => {
      if (!suppressSelfModelEventRef.current) refreshModels();
    };
    if (settingsOnly) {
      refreshModels();
      window.addEventListener(LOCAL_MODELS_CHANGED_EVENT, handleModelsChanged);
      window.addEventListener("openwhispr-models-cleared", handleModelsChanged);
      window.addEventListener("focus", handleModelsChanged);
    }
    return () => {
      active = false;
      window.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, handleModelsChanged);
      window.removeEventListener("openwhispr-models-cleared", handleModelsChanged);
      window.removeEventListener("focus", handleModelsChanged);
      remove?.();
    };
  }, [captions, settingsOnly, refreshModels]);

  async function perform(task: string, action: () => Promise<unknown>) {
    setPending(task);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending("");
    }
  }

  function save<K extends keyof Preferences>(key: K, value: Preferences[K]) {
    return perform("save", async () => {
      const settings = await request<Preferences>("save", { [key]: value });
      setSnapshot((current) => current && { ...current, settings });
    });
  }

  function runModel(
    kind: AccessibilityModelKind,
    action: "download" | "import" | "remove",
    id: string | undefined,
    key: "recognition" | "translator" | "voice"
  ) {
    void perform(`${action}-${kind}`, async () => {
      if (kind === "recognition" && action === "import") {
        const result = await window.electronAPI?.importWhisperModel?.();
        if (result?.canceled) return;
        if (!result?.success) {
          throw new Error(
            result?.code === "GGUF_UNSUPPORTED"
              ? t("transcription.whisperImport.errors.ggufUnsupported")
              : (result?.error ?? t("transcription.whisperImport.errors.invalidModel"))
          );
        }
        await fetchModels();
        notifySharedModelsChanged();
        return;
      }
      const result = await request<string | { shared?: boolean }>("model", kind, action, id);
      const lists = await fetchModels();
      if (action === "remove") {
        if (kind === "recognition") {
          clearMissingLocalModelSelections((modelId) => modelId !== id, "whisper");
          clearMissingLocalModelSelections((modelId) => modelId !== id, "parakeet");
        } else if (kind === "translation" && typeof result === "object" && result?.shared) {
          clearMissingLocalModelSelections((modelId) => modelId !== id, "llm");
        }
        if (kind !== "voice") notifySharedModelsChanged();
        return;
      }
      if (action === "download" && kind !== "voice") {
        notifySharedModelsChanged();
      }
      const next = action === "download" ? id : typeof result === "string" ? result : undefined;
      const listKey = kind === "voice" ? "voices" : kind;
      const known = lists?.[listKey]?.find((model) => model?.id === next);
      if (next && known?.installed && next !== snapshotRef.current?.settings[key]) {
        const settings = await request<Preferences>("save", { [key]: next });
        setSnapshot((current) => current && { ...current, settings });
      }
    });
  }

  if (!snapshot)
    return (
      <p role={error ? "alert" : "status"} className="p-4 text-sm">
        {error || t("common.loading")}
      </p>
    );
  const { settings, state } = snapshot;
  const enabled = captions ? settings.captionsEnabled : settings.speechEnabled;
  const running = captions
    ? ["starting", "active"].includes(state.captions)
    : ["starting", "playing"].includes(state.speech);
  const status = captions ? state.captions : state.speech;
  const displayError = error || modelsError || (captions ? state.captionError : state.speechError);
  const modelsLoading = settingsOnly && !modelsSettled && modelLists === undefined;

  function languageSelect(
    key: "captionSource" | "captionTarget" | "speechSource" | "speechTarget",
    source: boolean
  ) {
    return (
      <Field label={t(source ? "accessibility.inputLanguage" : "accessibility.outputLanguage")}>
        <select
          className={inputClass}
          disabled={!!pending}
          value={settings[key]}
          onChange={(event) => void save(key, event.target.value)}
        >
          <option value={source ? "auto" : "original"}>
            {t(source ? "accessibility.auto" : "accessibility.original")}
          </option>
          {LANGUAGES.map((code) => (
            <option key={code} value={code}>
              {languageName(t, code)}
            </option>
          ))}
          {!["auto", "original", ...LANGUAGES].includes(settings[key]) && (
            <option value={settings[key]}>{languageName(t, settings[key])}</option>
          )}
        </select>
      </Field>
    );
  }

  function modelPicker(
    key: "recognition" | "translator" | "voice",
    kind: AccessibilityModelKind,
    models: Model[] | undefined
  ) {
    return (
      <SettingsPanel data-testid={`accessibility-panel-${kind}`}>
        <SettingsPanelRow>
          <AccessibilityModelPicker
            kind={kind}
            title={t(`accessibility.${key}`)}
            models={Array.isArray(models) ? models : []}
            loading={modelsLoading}
            inventoryLoaded={Array.isArray(models)}
            selectedId={settings[key]}
            pending={pending}
            importLabel={t(`accessibility.import_${kind}`)}
            onSelect={(id) => void save(key, id)}
            onDownload={(id) => runModel(kind, "download", id, key)}
            onRemove={(id) => runModel(kind, "remove", id, key)}
            onImport={() => runModel(kind, "import", undefined, key)}
          />
        </SettingsPanelRow>
        <SettingsPanelRow>
          <HuggingFaceWhisperBrowser
            kind={kind === "recognition" ? "whisper" : kind}
            testIdPrefix={`${mode}-hf-${kind}`}
            onInstalled={() => refreshModels()}
          />
        </SettingsPanelRow>
      </SettingsPanel>
    );
  }

  return (
    <section
      className={settingsOnly ? "space-y-4" : "mx-auto w-full max-w-2xl space-y-5 px-6 py-5"}
    >
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t(`accessibility.${mode}`)}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          {t(`accessibility.${mode}Description`)}
        </p>
      </div>
      {displayError && (
        <p
          role="alert"
          className="rounded-md border border-destructive/35 px-3 py-2 text-sm text-destructive"
        >
          {displayError}
        </p>
      )}
      {pending &&
        !["start", "stop", "read"].includes(pending) &&
        !pending.startsWith("download") &&
        !pending.startsWith("remove") && (
          <p role="status" className="text-sm text-muted-foreground">
            {t("accessibility.working")}
          </p>
        )}
      {settingsOnly ? (
        <>
          <SettingsPanel>
            <SettingsPanelRow>
              <SettingsRow
                label={t(captions ? "accessibility.enableCaptions" : "accessibility.enableSpeech")}
              >
                <Toggle
                  checked={enabled}
                  disabled={!!pending}
                  ariaLabel={t(
                    captions ? "accessibility.enableCaptions" : "accessibility.enableSpeech"
                  )}
                  onChange={(checked) =>
                    void save(captions ? "captionsEnabled" : "speechEnabled", checked)
                  }
                />
              </SettingsRow>
            </SettingsPanelRow>
            <SettingsPanelRow className="grid gap-3 sm:grid-cols-2">
              {languageSelect(captions ? "captionSource" : "speechSource", true)}
              {languageSelect(captions ? "captionTarget" : "speechTarget", false)}
              {captions &&
                (settings.captionTarget === "original" ||
                  settings.captionSource === settings.captionTarget) && (
                  <p className="text-xs text-muted-foreground sm:col-span-2">
                    {t("accessibility.sameLanguageCaptions")}
                  </p>
                )}
            </SettingsPanelRow>
            {captions && (
              <SettingsPanelRow>
                <Field label={t("accessibility.audioOutput")}>
                  <select
                    className={inputClass}
                    value={settings.audioOutput}
                    disabled={!!pending}
                    onChange={(event) => void save("audioOutput", event.target.value)}
                  >
                    <option value="">{t("accessibility.defaultOutput")}</option>
                    {settings.audioOutput &&
                      !modelLists?.audioOutputs?.includes(settings.audioOutput) && (
                        <option value={settings.audioOutput}>{settings.audioOutput}</option>
                      )}
                    {modelLists?.audioOutputs?.map((name) => (
                      <option key={name} value={name}>
                        {name.replace(/\.monitor$/, "")}
                      </option>
                    ))}
                  </select>
                </Field>
              </SettingsPanelRow>
            )}
          </SettingsPanel>
          {captions && modelPicker("recognition", "recognition", modelLists?.recognition)}
          {modelPicker("translator", "translation", modelLists?.translation)}
          {!captions && modelPicker("voice", "voice", modelLists?.voices)}
          {!captions && (
            <SettingsPanel>
              <SettingsPanelRow>
                <p className="mb-2 text-sm text-muted-foreground">
                  {t(
                    modelLists?.engine?.installed
                      ? "accessibility.engineReady"
                      : "accessibility.engineMissing"
                  )}
                </p>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!!pending}
                  onClick={() =>
                    void perform("engine", async () => {
                      await request("engine");
                      await fetchModels();
                    })
                  }
                >
                  {t("accessibility.chooseEngine")}
                </Button>
              </SettingsPanelRow>
            </SettingsPanel>
          )}
        </>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" onClick={onOpenSettings}>
            {t("accessibility.settings")}
          </Button>
          {captions && (
            <Button
              disabled={!enabled || !!pending}
              onClick={() =>
                void perform(running ? "stop" : "start", () => request(running ? "stop" : "start"))
              }
            >
              {t(running ? "accessibility.stopCaptions" : "accessibility.startCaptions")}
            </Button>
          )}
        </div>
      )}
      {!settingsOnly && captions && (
        <div
          className="min-h-24 whitespace-pre-line rounded-lg border border-border bg-card px-4 py-3 text-sm"
          aria-live="polite"
        >
          {state.lines.length
            ? state.lines.join("\n")
            : t(enabled ? `accessibility.status.${status}` : "accessibility.enableFirst")}
        </div>
      )}
      {!settingsOnly && !captions && (
        <>
          {enabled && (
            <p className="text-sm text-muted-foreground">
              {snapshot.shortcutAvailable
                ? t("accessibility.selectHint", { shortcut: formatHotkeyLabel(settings.shortcut) })
                : t("accessibility.speechShortcutUnavailable")}
            </p>
          )}
          <Field label={t("accessibility.text")}>
            <Textarea
              value={text}
              onChange={(event) => setText(event.target.value)}
              maxLength={6000}
              rows={4}
            />
          </Field>
          <div className="flex items-center gap-3">
            <Button
              disabled={!enabled || (!running && (!text.trim() || !!pending))}
              onClick={() => {
                if (running)
                  void request("stopReading").catch((reason) => setError(reason.message));
                else void perform("read", () => request("read", text));
              }}
            >
              {t(running ? "accessibility.stopSpeech" : "accessibility.read")}
            </Button>
            <span role="status" className="text-sm text-muted-foreground">
              {t(enabled ? `accessibility.status.${status}` : "accessibility.enableFirst")}
            </span>
          </div>
        </>
      )}
    </section>
  );
}
