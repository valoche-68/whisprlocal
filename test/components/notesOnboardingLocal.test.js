const test = require("node:test");
const assert = require("node:assert/strict");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// WhisprLocal's Notes onboarding sets up the model with the same editor as Settings,
// which offers only Local and Self-hosted, never the hosted or BYOK cloud picker.
// The harness renders i18n keys verbatim, so assertions match raw keys.
async function renderOnboarding(t, settings) {
  installBrowserGlobals(t);
  globalThis.__notesOnboardingSettings = settings;
  t.after(() => {
    delete globalThis.__notesOnboardingSettings;
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "whisprlocal-notes-onboarding-test-",
    mockModules: {
      "/stores/settingsStore": `
        export const selectPolicyEffectiveSettings = (settings) => settings;
        export const useSettingsStore = (selector) => selector(globalThis.__notesOnboardingSettings);
      `,
      "/hooks/usePolicy": `export const usePolicySnapshot = () => ({ status: "unmanaged" });`,
      "/hooks/useUsage": `
        export const useUsage = () => { throw new Error("Notes onboarding must not read plans"); };
      `,
      "/settings/InferenceConfigEditor": `
        import { createElement } from "react";
        export default function InferenceConfigEditor(props) {
          return createElement("div", { "data-inference-scope": props.scope, "data-allowed-modes": props.allowedModes?.join(",") });
        }
      `,
      "/ReasoningModelSelector": `
        import { createElement } from "react";
        export default function ReasoningModelSelector() {
          return createElement("div", null, "cloud-reasoning-selector");
        }
      `,
      "/stores/actionStore": `
        export const useActionsOfKind = () => [];
        export const initializeActions = () => {};
        export const getActionName = (action) => action?.name ?? "";
        export const getActionDescription = (action) => action?.description ?? "";
        export const resolveTemplate = () => null;
      `,
      "/hooks/useSystemAudioPermission": `
        export const useSystemAudioPermission = () => ({
          granted: true, mode: "unsupported", request: async () => {},
        });
      `,
      "/utils/systemAudioAccess": `export const canManageSystemAudioInApp = () => false;`,
      "/ui/useToast": `export const useToast = () => ({ toast: () => {} });`,
      "/hooks/useDialogs": `
        export const useDialogs = () => ({ alertDialog: { open: false }, hideAlertDialog: () => {} });
      `,
      "/ui/dialog": `export const AlertDialog = () => null;`,
    },
  });
  const mod = await vite.ssrLoadModule("/components/notes/NotesOnboarding.tsx");
  return renderToStaticMarkup(createElement(mod.default, { onComplete: () => {} }));
}

test("a leftover hosted cleanup selection is not configured and opens the local editor", async (t) => {
  const markup = await renderOnboarding(t, {
    isSignedIn: true,
    cleanupMode: "openwhispr",
    cleanupCloudMode: "openwhispr",
    useCleanupModel: true,
    cleanupModel: "",
  });

  assert.match(markup, /notes\.onboarding\.llm\.title/);
  assert.match(markup, /data-inference-scope="dictationCleanup"/);
  assert.match(markup, /data-allowed-modes="local"/);
  assert.doesNotMatch(markup, /notes\.onboarding\.llm\.configured/);
  assert.doesNotMatch(markup, /cloud-reasoning-selector/);
});

test("a chosen local model reads as configured and keeps the editor collapsed", async (t) => {
  const markup = await renderOnboarding(t, {
    isSignedIn: false,
    cleanupMode: "local",
    useCleanupModel: true,
    cleanupModel: "qwen3-1.7b",
  });

  assert.match(markup, /notes\.onboarding\.llm\.configured/);
  assert.doesNotMatch(markup, /data-inference-scope/);
  assert.doesNotMatch(markup, /cloud-reasoning-selector/);
});
