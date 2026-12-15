import React, { useState, useEffect, useCallback, useRef } from "react";
import { useTranslation } from "react-i18next";
import { SettingsRow } from "./SettingsSection";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";
import { Button } from "./button";
import { RefreshCw, Mic } from "../icons";
import { isBuiltInMicrophone } from "../../utils/audioDeviceUtils";
import {
  CHROMIUM_ALIAS_DEVICE_IDS,
  resolveSystemDefaultMicDevice,
} from "../../helpers/microphoneSelection";
import { resolveMicDeviceSelection } from "../../helpers/micDeviceSelection";
import { MIC_WARM_HOLD_CHOICES } from "../../stores/settingsStore";

interface AudioDevice {
  kind: "audioinput";
  deviceId: string;
  label: string;
  isBuiltIn: boolean;
}

interface MicrophoneSettingsProps {
  microphoneSelectionMode: "system" | "built-in" | "specific";
  selectedMicDeviceId: string;
  selectedMicDeviceLabel: string;
  micWarmHoldSeconds: number;
  onSelectionModeChange: (mode: "system" | "built-in" | "specific") => void;
  onDeviceSelect: (deviceId: string, label: string) => void;
  onMicWarmHoldSecondsChange: (seconds: number) => void;
}

export const MicrophoneSettings: React.FC<MicrophoneSettingsProps> = ({
  microphoneSelectionMode,
  selectedMicDeviceId,
  selectedMicDeviceLabel,
  micWarmHoldSeconds,
  onSelectionModeChange,
  onDeviceSelect,
  onMicWarmHoldSecondsChange,
}) => {
  const { t } = useTranslation();
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [systemDefaultLabel, setSystemDefaultLabel] = useState("");
  const loadRequest = useRef(0);
  const selectionRef = useRef({
    selectedMicDeviceId,
    selectedMicDeviceLabel,
    onDeviceSelect,
  });
  selectionRef.current = {
    selectedMicDeviceId,
    selectedMicDeviceLabel,
    onDeviceSelect,
  };

  const loadDevices = useCallback(async () => {
    const request = ++loadRequest.current;
    setIsLoading(true);
    setError(null);

    try {
      // Acquiring the mic just to read labels interrupts other audio (pauses
      // music on macOS), so only do it when labels or real device IDs are missing.
      let allDevices = await navigator.mediaDevices.enumerateDevices();
      if (request !== loadRequest.current) return;
      const hasLabeledDevice = allDevices.some(
        (d) => d.kind === "audioinput" && Boolean(d.deviceId) && Boolean(d.label)
      );
      if (!hasLabeledDevice) {
        const access = await window.electronAPI?.requestMicrophoneAccess?.();
        if (request !== loadRequest.current) return;
        if (access?.granted === false) {
          setError(t("microphoneSettings.errors.unableToAccess"));
          return;
        }
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        stream.getTracks().forEach((track) => track.stop());
        if (request !== loadRequest.current) return;
        allDevices = await navigator.mediaDevices.enumerateDevices();
        if (request !== loadRequest.current) return;
      }

      const audioInputs = allDevices
        .filter((d) => d.kind === "audioinput")
        .map((d) => ({
          kind: "audioinput" as const,
          deviceId: d.deviceId,
          label: d.label || `Microphone ${d.deviceId.slice(0, 8)}`,
          isBuiltIn: isBuiltInMicrophone(d.label),
        }));

      setDevices(audioInputs);
      const nativeDefault = await window.electronAPI?.getSystemDefaultMicrophone?.();
      if (request !== loadRequest.current) return;
      const resolvedDefault = resolveSystemDefaultMicDevice(audioInputs, nativeDefault);
      setSystemDefaultLabel(nativeDefault?.name || resolvedDefault.device?.label || "");
      const {
        selectedMicDeviceId: currentId,
        selectedMicDeviceLabel: currentLabel,
        onDeviceSelect: selectDevice,
      } = selectionRef.current;
      const resolvedSelection = resolveMicDeviceSelection(audioInputs, currentId, currentLabel);
      if (
        resolvedSelection.device &&
        resolvedSelection.device.deviceId &&
        !CHROMIUM_ALIAS_DEVICE_IDS.has(resolvedSelection.device.deviceId) &&
        (resolvedSelection.status === "remapped" || !currentLabel)
      ) {
        selectDevice(resolvedSelection.device.deviceId, resolvedSelection.device.label);
      }
    } catch {
      if (request === loadRequest.current) setError(t("microphoneSettings.errors.unableToAccess"));
    } finally {
      if (request === loadRequest.current) setIsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    loadDevices();

    const handleDeviceChange = () => loadDevices();
    navigator.mediaDevices.addEventListener("devicechange", handleDeviceChange);

    return () => {
      navigator.mediaDevices.removeEventListener("devicechange", handleDeviceChange);
    };
  }, [loadDevices]);

  const selectableDevices = devices.filter(
    (device) => Boolean(device.deviceId) && !CHROMIUM_ALIAS_DEVICE_IDS.has(device.deviceId)
  );
  const builtInDevice = selectableDevices.find((d) => d.isBuiltIn);
  const hasValidSpecificId =
    Boolean(selectedMicDeviceId) && !CHROMIUM_ALIAS_DEVICE_IDS.has(selectedMicDeviceId);
  const selectedDevice = hasValidSpecificId
    ? selectableDevices.find((d) => d.deviceId === selectedMicDeviceId)
    : undefined;

  useEffect(() => {
    if (microphoneSelectionMode === "specific" && !hasValidSpecificId) {
      onSelectionModeChange("system");
    }
  }, [microphoneSelectionMode, hasValidSpecificId, onSelectionModeChange]);

  const selectorValue =
    microphoneSelectionMode === "system" ||
    (microphoneSelectionMode === "specific" && !hasValidSpecificId)
      ? "__system__"
      : microphoneSelectionMode === "built-in"
        ? "__built-in__"
        : selectedMicDeviceId;

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <label className="text-sm font-medium text-foreground">
            {t("microphoneSettings.inputDevice")}
          </label>
          <Button
            variant="ghost"
            size="icon"
            onClick={loadDevices}
            disabled={isLoading}
            className="size-7"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? "animate-spin" : ""}`} />
          </Button>
        </div>

        {error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : (
          <Select
            value={selectorValue}
            onValueChange={(value) => {
              if (value === "__system__") {
                onSelectionModeChange("system");
                return;
              }
              if (value === "__built-in__") {
                onSelectionModeChange("built-in");
                return;
              }
              const device = selectableDevices.find((candidate) => candidate.deviceId === value);
              if (!device) return;
              onDeviceSelect(value, device.label);
              onSelectionModeChange("specific");
            }}
          >
            <SelectTrigger className="w-full">
              <SelectValue placeholder={t("microphoneSettings.selectPlaceholder")}>
                {microphoneSelectionMode === "system" ||
                (microphoneSelectionMode === "specific" && !hasValidSpecificId)
                  ? `${t("microphoneSettings.systemDefault")}${systemDefaultLabel ? ` — ${systemDefaultLabel}` : ""}`
                  : microphoneSelectionMode === "built-in"
                    ? t("microphoneSettings.preferBuiltIn.label")
                    : selectedDevice?.label ||
                      selectedMicDeviceLabel ||
                      t("microphoneSettings.unknownDevice")}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="__system__">{t("microphoneSettings.systemDefault")}</SelectItem>
              <SelectItem value="__built-in__">
                {t("microphoneSettings.preferBuiltIn.label")}
              </SelectItem>
              {selectableDevices.map((device) => (
                <SelectItem key={device.deviceId} value={device.deviceId}>
                  {device.label}
                  {device.isBuiltIn && (
                    <span className="ml-2 text-xs text-muted-foreground">
                      {t("microphoneSettings.builtIn")}
                    </span>
                  )}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}

        <p className="text-xs text-muted-foreground">{t("microphoneSettings.helpText")}</p>
      </div>

      {microphoneSelectionMode === "built-in" && builtInDevice && (
        <div className="p-3 bg-success/10 dark:bg-success/20 border border-success/30 rounded-lg">
          <div className="flex items-center gap-2">
            <Mic className="w-4 h-4 text-success dark:text-success" />
            <span className="text-sm text-success dark:text-success">
              {t("microphoneSettings.using", { device: builtInDevice.label })}
            </span>
          </div>
        </div>
      )}

      {microphoneSelectionMode === "built-in" && !builtInDevice && devices.length > 0 && (
        <div className="p-3 bg-warning/10 dark:bg-warning/20 border border-warning/30 rounded-lg">
          <p className="text-sm text-warning dark:text-warning">
            {t("microphoneSettings.noBuiltInDetected")}
          </p>
        </div>
      )}

      <SettingsRow
        label={t("microphoneSettings.warmHold.label")}
        description={t("microphoneSettings.warmHold.description")}
      >
        <Select
          value={String(micWarmHoldSeconds)}
          onValueChange={(value) => onMicWarmHoldSecondsChange(Number(value))}
        >
          <SelectTrigger className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {/* Derived from the store's whitelist so a new option can't silently
                snap to 0 in the setter; its label key is the value itself. */}
            {MIC_WARM_HOLD_CHOICES.map((seconds) => (
              <SelectItem key={seconds} value={String(seconds)}>
                {t(`microphoneSettings.warmHold.options.${seconds}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      {micWarmHoldSeconds > 0 && (
        <p className="text-xs text-muted-foreground">
          {t("microphoneSettings.warmHold.privacyNote")}
        </p>
      )}
    </div>
  );
};

export default MicrophoneSettings;
