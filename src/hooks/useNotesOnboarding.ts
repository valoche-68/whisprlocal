import { useState, useCallback } from "react";
import { useShallow } from "zustand/react/shallow";
import { selectPolicyEffectiveSettings, useSettingsStore } from "../stores/settingsStore";
import { usePolicySnapshot } from "./usePolicy";

interface UseNotesOnboardingReturn {
  isComplete: boolean;
  isLLMConfigured: boolean;
  complete: () => void;
}

// This onboarding card configures an on-device model.
export function useNotesOnboarding(): UseNotesOnboardingReturn {
  const policyState = usePolicySnapshot();
  const { useCleanupModel, effectiveModel, mode } = useSettingsStore(
    useShallow((settings) => {
      const effective = selectPolicyEffectiveSettings(settings, policyState);
      return {
        useCleanupModel: effective.useCleanupModel,
        effectiveModel: effective.cleanupModel,
        mode: effective.cleanupMode,
      };
    })
  );

  const [isComplete, setIsComplete] = useState(
    () => localStorage.getItem("notesOnboardingComplete") === "true"
  );

  const isLLMConfigured = mode === "local" && useCleanupModel && !!effectiveModel;

  const complete = useCallback(() => {
    localStorage.setItem("notesOnboardingComplete", "true");
    setIsComplete(true);
  }, []);

  return { isComplete, isLLMConfigured, complete };
}
