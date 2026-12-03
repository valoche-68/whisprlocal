import { useState, useCallback } from "react";
import { useShallow } from "zustand/react/shallow";
import { selectPolicyEffectiveSettings, useSettingsStore } from "../stores/settingsStore";
import { usePolicySnapshot } from "./usePolicy";

interface UseNotesOnboardingReturn {
  isComplete: boolean;
  isLLMConfigured: boolean;
  complete: () => void;
}

// WhisprLocal has no account plans or hosted modes: only a model the user set up
// (local or self-hosted) counts as configured, never a leftover cloud selection.
export function useNotesOnboarding(): UseNotesOnboardingReturn {
  const policyState = usePolicySnapshot();
  const { useCleanupModel, effectiveModel } = useSettingsStore(
    useShallow((settings) => {
      const effective = selectPolicyEffectiveSettings(settings, policyState);
      return {
        useCleanupModel: effective.useCleanupModel,
        effectiveModel: effective.cleanupModel,
      };
    })
  );

  const [isComplete, setIsComplete] = useState(
    () => localStorage.getItem("notesOnboardingComplete") === "true"
  );

  const isLLMConfigured = useCleanupModel && !!effectiveModel;

  const complete = useCallback(() => {
    localStorage.setItem("notesOnboardingComplete", "true");
    setIsComplete(true);
  }, []);

  return { isComplete, isLLMConfigured, complete };
}
