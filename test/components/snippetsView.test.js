const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { ENGLISH_I18N_MOCK, installHappyDom, interactions, text } = require("../lib/happyDomDialog");

let happyWindow;
let createRoot;
let ui;
let SnippetsView;
let expandSnippets;
let snippetLocale;

test.before(async (t) => {
  ({ happyWindow, createRoot } = await installHappyDom());
  ui = interactions(happyWindow);
  const vite = await createRendererServer(t, {
    cachePrefix: "whisprlocal-snippets-view-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": ENGLISH_I18N_MOCK,
      "/hooks/useSettings": "export const useSettings = () => globalThis.__snippetSettings;",
      "/hooks/useListsOwnerRevision": "export const useListsOwnerRevision = () => 17;",
      "/components/DictionaryEmptyIllustration":
        "export default function Illustration() { return null; }",
    },
  });
  ({ default: SnippetsView } = await vite.ssrLoadModule("/components/SnippetsView.tsx"));
  ({ expandSnippets, snippetLocale } = await vite.ssrLoadModule("/utils/snippets.ts"));
});

test.after(async () => happyWindow.happyDOM.close());

async function mount(t, snippets = []) {
  const saved = [];
  globalThis.__snippetSettings = {
    snippets,
    setSnippets(next, owner) {
      saved.push({ snippets: next, owner });
      globalThis.__snippetSettings.snippets = next;
    },
  };
  const doc = happyWindow.document;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await ui.act(() => root.unmount());
    container.remove();
    delete globalThis.__snippetSettings;
  });
  await ui.act(() => root.render(React.createElement(SnippetsView)));
  return { doc, container, saved };
}

function button(parent, label) {
  const control = [...parent.querySelectorAll("button")].find(
    (item) => (item.getAttribute("aria-label") || text(item)) === label
  );
  assert.ok(control, `missing button: ${label}`);
  return control;
}

test("create a snippet, expand the editor and save the original template from its dated preview", async (t) => {
  const { doc, container, saved } = await mount(t);
  const now = new Date(2026, 3, 17, 12);
  t.mock.timers.enable({ apis: ["Date"], now: now.getTime() });
  await ui.click(button(container, "New snippet"));
  const trigger = container.querySelector("input");
  await ui.type(trigger, "  today please  ");
  await ui.press(trigger, "Enter");
  const dialog = doc.querySelector('[role="dialog"]');
  assert.equal(dialog.querySelector("#snippet-trigger").value, "today please");
  const submit = button(dialog, "Create snippet");
  assert.ok(submit.disabled);
  const field = dialog.querySelector("#snippet-replacement");
  await ui.typeText(field, "Today: abc\nEnd");
  field.setSelectionRange(7, 10);
  await ui.click(button(dialog, "{{date}}"));
  const template = "Today: {{date}}\nEnd";
  assert.equal(field.value, template);
  assert.equal(submit.disabled, false);

  const expand = button(dialog, "Expand editor");
  assert.equal(expand.getAttribute("aria-pressed"), "false");
  await ui.click(expand);
  assert.equal(button(dialog, "Collapse editor").getAttribute("aria-pressed"), "true");
  assert.ok(dialog.classList.contains("sm:max-w-4xl"));
  await ui.pressTab(button(dialog, "Preview"));
  const preview = dialog.querySelector('[role="tabpanel"][data-state="active"]');
  const locale = snippetLocale("en");
  const formatter = new Intl.DateTimeFormat(locale, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
  const date = formatter.format(now);
  assert.equal(preview.textContent, `Today: ${date}\nEnd`);
  await ui.click(button(dialog, "Collapse editor"));
  assert.ok(dialog.classList.contains("sm:max-w-lg"));
  await ui.click(submit);
  assert.deepEqual(saved, [
    { owner: 17, snippets: [{ trigger: "today please", replacement: template }] },
  ]);
  assert.equal(doc.querySelector('[role="dialog"]'), null);
  const tomorrow = new Date(2026, 3, 18, 12);
  assert.equal(
    expandSnippets("today please", saved[0].snippets, { locale, now: tomorrow }),
    `Today: ${formatter.format(tomorrow)}\nEnd`
  );
});

test("editing rejects duplicate triggers and saves only the chosen snippet after switching tabs", async (t) => {
  const first = { trigger: "greet", replacement: "Hello" };
  const second = { trigger: "sign off", replacement: "Thanks!" };
  const { doc, container, saved } = await mount(t, [first, second]);
  await ui.click(button(container, "Edit sign off"));
  const dialog = doc.querySelector('[role="dialog"]');
  const trigger = dialog.querySelector("#snippet-trigger");
  const field = dialog.querySelector("#snippet-replacement");
  assert.equal(trigger.value, second.trigger);
  assert.equal(field.value, second.replacement);
  const save = button(dialog, "Save");
  await ui.type(trigger, " GREET ");
  assert.ok(save.disabled);
  assert.match(text(dialog), /trigger already exists/);
  await ui.type(trigger, "Farewell");
  const replacement = "Best,\nAlex {{date}}";
  await ui.typeText(field, replacement);
  await ui.pressTab(button(dialog, "Preview"));
  await ui.pressTab(button(dialog, "Write"));
  assert.equal(dialog.querySelector("#snippet-replacement").value, replacement);
  assert.equal(save.disabled, false);
  await ui.click(save);
  assert.deepEqual(saved, [{ owner: 17, snippets: [first, { trigger: "Farewell", replacement }] }]);
  assert.equal(doc.querySelector('[role="dialog"]'), null);
});

test("Ctrl+Enter in the preview saves once and reopening starts in compact write mode", async (t) => {
  const { doc, container, saved } = await mount(t, [{ trigger: "stamp", replacement: "{{date}}" }]);
  await ui.click(button(container, "Edit stamp"));
  const dialog = doc.querySelector('[role="dialog"]');
  await ui.click(button(dialog, "Expand editor"));
  await ui.typeText(dialog.querySelector("#snippet-replacement"), "On {{date}}");
  await ui.pressTab(button(dialog, "Preview"));
  const preview = dialog.querySelector('[role="tabpanel"][data-state="active"]');
  await ui.act(() =>
    preview.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
    )
  );
  assert.deepEqual(saved, [
    { owner: 17, snippets: [{ trigger: "stamp", replacement: "On {{date}}" }] },
  ]);
  await ui.click(button(container, "Edit stamp"));
  const reopened = doc.querySelector('[role="dialog"]');
  assert.equal(button(reopened, "Expand editor").getAttribute("aria-pressed"), "false");
  assert.equal(button(reopened, "Write").getAttribute("aria-selected"), "true");
  assert.equal(reopened.querySelector("#snippet-replacement").value, "On {{date}}");
  await ui.click(button(reopened, "Cancel"));
  assert.equal(saved.length, 1);
});
