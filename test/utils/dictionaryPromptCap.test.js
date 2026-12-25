const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/dictionaryPromptCap.js");

test("formatDictionaryPrompt personal-only is unchanged", async () => {
  const { formatDictionaryPrompt } = await load();
  assert.equal(formatDictionaryPrompt([["a", "b"], [], []], 900), "a, b");
});

test("formatDictionaryPrompt drops lowest tier first and ends with the personal tier", async () => {
  const { formatDictionaryPrompt } = await load();
  const workspace = Array.from({ length: 300 }, (_, i) => `ws${String(i).padStart(8, "0")}`);
  const prompt = formatDictionaryPrompt([["Piha", "Biscuit"], [], workspace], 900);
  assert.ok(prompt.endsWith("Piha, Biscuit"));
  assert.ok(prompt.length <= 900);
  assert.ok(prompt.length > 800, "fills the budget with workspace words");
  const words = prompt.split(", ");
  assert.ok(words.indexOf("Piha") > words.findIndex((w) => w.startsWith("ws")));
  // Highest-priority workspace words are kept, in their own order.
  assert.equal(words[0], "ws00000000");
});

test("formatDictionaryPrompt keeps the higher tier last and drops whole words only", async () => {
  const { formatDictionaryPrompt } = await load();
  assert.equal(formatDictionaryPrompt([["P1"], ["S1"], ["W1"]], 100), "W1, S1, P1");
  // 9 chars fits "S1, P1" (6) plus nothing more; W1 is dropped, not truncated.
  assert.equal(formatDictionaryPrompt([["P1"], ["S1"], ["W1"]], 9), "S1, P1");
  // A budget below the first personal entry still sends its head (see below).
  assert.equal(formatDictionaryPrompt([["P1"], ["S1"], ["W1"]], 1), "P");
});

test("a first personal entry longer than the budget is cut down, not dropped", async () => {
  const { formatDictionaryPrompt, selectDictionaryPromptTiers, GROQ_PROMPT_CHARS } = await load();
  const long = "x".repeat(1000);
  const prompt = formatDictionaryPrompt([[long, "P2"], ["S1"], ["W1"]], GROQ_PROMPT_CHARS);
  assert.equal(prompt, "x".repeat(GROQ_PROMPT_CHARS), "the head of the entry, to the budget");
  assert.deepEqual(selectDictionaryPromptTiers([[long, "P2"], ["S1"], []], 10), [
    ["x".repeat(10)],
    [],
    [],
  ]);
  // An entry holding commas is cut back to its last comma inside the budget.
  assert.equal(formatDictionaryPrompt([["Smith, John, Doe"], [], []], 13), "Smith, John");
  // A comma at the very start is no cut point, as in trimDictionaryPrompt.
  assert.equal(formatDictionaryPrompt([[",abcdef"], [], []], 4), ",abc");
  // Shared words are never cut: only the first personal entry is.
  assert.equal(formatDictionaryPrompt([[], ["S".repeat(20)], []], 10), "");
  assert.equal(formatDictionaryPrompt([["P".repeat(20)], [], []], 0), "");
});

test("whole entries are kept up to the budget, an exact fit included", async () => {
  const { formatDictionaryPrompt } = await load();
  // "P1, P2" is exactly 6 characters.
  assert.equal(formatDictionaryPrompt([["P1", "P2", "P3"], [], []], 6), "P1, P2");
  // A later entry that doesn't fit is dropped whole, never cut.
  assert.equal(formatDictionaryPrompt([["P1", "P2", "P3"], [], []], 9), "P1, P2");
  assert.equal(formatDictionaryPrompt([["P1", "x".repeat(50)], [], []], 20), "P1");
});

test("formatDictionaryPrompt returns an empty string for empty tiers", async () => {
  const { formatDictionaryPrompt } = await load();
  assert.equal(formatDictionaryPrompt([[], [], []], 900), "");
});

test("shared limits bound only the shared fill, never the personal tier", async () => {
  const { formatDictionaryPrompt } = await load();
  const personal = ["P1", "P2"];
  // sharedChars caps the whole prompt once shared words join it.
  assert.equal(
    formatDictionaryPrompt([personal, ["S1"], ["W1"]], 900, { sharedChars: 10 }),
    "S1, P1, P2"
  );
  assert.equal(
    formatDictionaryPrompt([personal, ["S1", "S2"], []], 900, { sharedWords: 1 }),
    "S1, P1, P2"
  );
  assert.equal(
    formatDictionaryPrompt([personal, ["S1"], ["W1"]], 900, { totalTerms: 3 }),
    "S1, P1, P2"
  );
  // A personal tier past every shared limit is kept whole and takes no shared words.
  assert.equal(
    formatDictionaryPrompt([personal, ["S1"], []], 900, { sharedChars: 1, totalTerms: 1 }),
    "P1, P2"
  );
  // Without shared words the limits change nothing.
  assert.equal(
    formatDictionaryPrompt([personal, [], []], 900, {
      sharedChars: 1,
      sharedWords: 0,
      totalTerms: 0,
    }),
    "P1, P2"
  );
});

test("totalTerms counts a personal entry with commas as the terms a provider splits it into", async () => {
  const { formatDictionaryPrompt } = await load();
  assert.equal(
    formatDictionaryPrompt([["Smith, John"], ["S1"], []], 900, { totalTerms: 2 }),
    "Smith, John"
  );
  assert.equal(
    formatDictionaryPrompt([["Smith, John"], ["S1"], []], 900, { totalTerms: 3 }),
    "S1, Smith, John"
  );
});

test("selectDictionaryPromptTiers returns the kept words highest priority first", async () => {
  const { selectDictionaryPromptTiers } = await load();
  assert.deepEqual(selectDictionaryPromptTiers([["P1"], ["S1"], ["W1", "W2"]], 12), [
    ["P1"],
    ["S1"],
    ["W1"],
  ]);
});

test("sharedDictionaryPromptChars caps Whisper-style budgets at the decoder window", async () => {
  const {
    sharedDictionaryPromptChars,
    GROQ_PROMPT_CHARS,
    WHISPER_PROMPT_CHARS,
    WHISPER_DECODER_PROMPT_CHARS,
    TRANSCRIBE_PROMPT_CHARS,
  } = await load();
  assert.equal(sharedDictionaryPromptChars(GROQ_PROMPT_CHARS), WHISPER_DECODER_PROMPT_CHARS);
  assert.equal(sharedDictionaryPromptChars(WHISPER_PROMPT_CHARS), WHISPER_DECODER_PROMPT_CHARS);
  assert.equal(sharedDictionaryPromptChars(TRANSCRIBE_PROMPT_CHARS), TRANSCRIBE_PROMPT_CHARS);
});

test("isParakeetModel and dictionaryReachesTranscriptionModel exclude Parakeet variants", async () => {
  const { isParakeetModel, dictionaryReachesTranscriptionModel } = await load();
  const selfHosted = "http://192.168.0.217:8000/v1/audio/transcriptions";

  for (const model of [
    "nvidia/parakeet-tdt-0.6b-v3",
    "parakeet-tdt-0.6b-v3",
    "nvidia/parakeet-tdt_ctc-1.1b",
    "nvidia/parakeet-ctc-0.6b",
    "nvidia/parakeet-rnnt-1.1b",
    "parakeet_tdt_0.6b_v3",
    "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
    "C:\\models\\parakeet-tdt-0.6b-v3",
    "  nvidia/parakeet-tdt-0.6b-v3  ",
    "parakeet",
  ]) {
    assert.equal(isParakeetModel(model), true, model);
    assert.equal(dictionaryReachesTranscriptionModel(selfHosted, { model }), false, model);
  }

  for (const model of [
    "whisper-1",
    "gpt-4o-mini-transcribe",
    "openai/whisper-large-v3",
    "parakeets-custom",
    "",
  ]) {
    assert.equal(isParakeetModel(model), false, model);
    assert.equal(dictionaryReachesTranscriptionModel(selfHosted, { model }), true, model);
  }

  // OpenRouter stays excluded with or without a model argument.
  const openRouter = "https://openrouter.ai/api/v1/audio/transcriptions";
  assert.equal(dictionaryReachesTranscriptionModel(openRouter), false);
  assert.equal(dictionaryReachesTranscriptionModel(openRouter, { model: "whisper-1" }), false);
});

test("isUnsupportedPromptError matches explicit prompt rejections only", async () => {
  const { isUnsupportedPromptError } = await load();
  for (const [status, body] of [
    [
      400,
      '{"error":{"message":"Parakeet TDT does not take a text prompt or hotwords.","type":"BadRequestError","code":400}}',
    ],
    [400, '{"error":{"message":"prompt is not supported by this model"}}'],
    [400, "Unsupported parameter: 'prompt'"],
    [400, "Unrecognized request arguments supplied: prompt, stream"],
    [400, "unsupported form field 'prompt'"],
    [400, "Unsupported fields: prompt"],
    [400, "Parakeet TDT doesn't support prompt"],
    [400, "Parakeet models do not support prompt"],
    [400, "prompt isn't supported by this model"],
    [400, "Additional properties are not allowed ('prompt' was unexpected)"],
    [400, "prompt for parakeet-tdt-0.6b-v3 is not supported"],
    [422, '{"detail":"unexpected field prompt"}'],
    [
      422,
      '{"detail":[{"type":"extra_forbidden","loc":["body","prompt"],"msg":"Extra inputs are not permitted","input":"OpenWhispr"}]}',
    ],
    [
      422,
      '{"detail":[{"loc":["body","prompt"],"msg":"extra fields not permitted","type":"value_error.extra"}]}',
    ],
    [422, "Unsupported transcription fields; streaming and prompts are not supported"],
    [422, "Prompt biasing is not supported."],
    [400, '{\n  "error": "unsupported parameter",\n  "param": "prompt"\n}'],
  ]) {
    assert.equal(isUnsupportedPromptError(status, body), true, `${status}: ${body}`);
  }

  for (const [status, body] of [
    [500, "Parakeet TDT does not take a text prompt or hotwords."],
    [400, "Invalid audio file"],
    [400, "Model not found"],
    [400, "Prompt must be less than 896 characters"],
    [400, ""],
  ]) {
    assert.equal(isUnsupportedPromptError(status, body), false, `${status}: ${body}`);
  }
});
