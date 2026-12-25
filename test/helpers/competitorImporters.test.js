const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
test("plain Node ESM (without tsx) imports registry.js cleanly without js-yaml default export crash", () => {
  execFileSync(
    process.execPath,
    [
      "-e",
      'import("./src/helpers/importers/registry.js").then((m) => { if (!m.runImporterForPaths) process.exit(1); })',
    ],
    { cwd: process.cwd(), stdio: "pipe" }
  );
});

test("Wispr Flow CSV & JSON parsers extract dictionary words and snippets cleanly", async () => {
  const { parseWisprFlowDictionaryCsv, parseWisprFlowSnippetsJson } =
    await import("../../src/helpers/importers/sources/wisprFlowImport.js");

  const csv = [
    "misspelling,correction",
    "open whisper,OpenWhispr",
    "Kuber netties,Kubernetes",
    "Anthropic,",
  ].join("\n");
  const dictBundle = parseWisprFlowDictionaryCsv(csv);
  assert.deepEqual(dictBundle.dictionary, ["OpenWhispr", "Kubernetes", "Anthropic"]);
  assert.deepEqual(dictBundle.snippets, [
    { trigger: "open whisper", replacement: "OpenWhispr" },
    { trigger: "Kuber netties", replacement: "Kubernetes" },
  ]);

  const json = JSON.stringify([
    { name: "my email", text: "chad@example.com" },
    { name: "cal link", text: "https://cal.com/chad" },
  ]);
  const snippetBundle = parseWisprFlowSnippetsJson(json);
  assert.equal(snippetBundle.snippets.length, 2);
  assert.equal(snippetBundle.snippets[0].trigger, "my email");
  assert.equal(snippetBundle.snippets[0].replacement, "chad@example.com");
});

test("Notion parser strips 32-hex IDs, joins CSV metadata, detects AI meeting notes, and flattens folders", async () => {
  const { parseNotionEntries, stripNotionId } =
    await import("../../src/helpers/importers/sources/notionImport.js");

  assert.deepEqual(stripNotionId("Weekly Sync a1b2c3d4e5f67890abcdef1234567890.md"), {
    cleanName: "Weekly Sync",
    notionId: "a1b2c3d4e5f67890abcdef1234567890",
  });

  const entries = new Map([
    [
      "Export-root/Meetings aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.csv",
      Buffer.from(
        'Name,Date,Attendees\n"Q3 Planning",2026-08-20T14:00:00Z,"Alice <alice@example.com>, Bob <bob@example.com>"'
      ),
    ],
    [
      "Export-root/Meetings aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/Q3 Planning bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.md",
      Buffer.from(
        [
          "# Q3 Planning",
          "",
          "Key decision: ship unified importers.",
          "",
          "## Transcript",
          "Alice: Let us prioritize Wispr Flow and Superwhisper.",
          "Bob: Agreed, plus Notion and Google.",
        ].join("\n")
      ),
    ],
    [
      "Export-root/Engineering 11111111111111111111111111111111/Backend 22222222222222222222222222222222/Architecture 33333333333333333333333333333333.md",
      Buffer.from("See [RFC](RFC%2044444444444444444444444444444444.md) for details."),
    ],
  ]);

  const bundle = parseNotionEntries(entries);
  assert.equal(bundle.notes.length, 2);

  const meeting = bundle.notes.find((n) => n.title === "Q3 Planning");
  assert.ok(meeting);
  assert.equal(meeting.noteType, "meeting");
  assert.equal(meeting.createdAt, "2026-08-20 14:00:00");
  assert.equal(meeting.folderName, "Notion");
  assert.equal(meeting.subfolderName, "Meetings");
  assert.ok(meeting.transcript);
  assert.equal(JSON.parse(meeting.transcript).length, 2);
  assert.equal(JSON.parse(meeting.participants).length, 2);

  const arch = bundle.notes.find((n) => n.title === "Architecture");
  assert.ok(arch);
  assert.equal(arch.noteType, "personal");
  assert.equal(arch.subfolderName, "Engineering / Backend");
  assert.equal(arch.content, "See [RFC](RFC.md) for details.");
});

test("Google Keep, Google Docs/Meet, and Gboard parsers handle checklists, Gemini notes, and TSV", async () => {
  const { parseGoogleKeepEntries, parseGoogleDocsEntries, parseGboardDictionaryText } =
    await import("../../src/helpers/importers/sources/googleImport.js");

  const keepEntries = new Map([
    [
      "Takeout/Keep/groceries.json",
      Buffer.from(
        JSON.stringify({
          title: "Launch Checklist",
          listContent: [
            { text: "Write parsers", isChecked: true },
            { text: "Ship release", isChecked: false },
          ],
          labels: [{ name: "Work" }],
          createdTimestampUsec: 1754049600000000,
          isTrashed: false,
        })
      ),
    ],
    [
      "Takeout/Keep/trashed.json",
      Buffer.from(JSON.stringify({ title: "Old", textContent: "Trash", isTrashed: true })),
    ],
  ]);
  const keepBundle = parseGoogleKeepEntries(keepEntries);
  assert.equal(keepBundle.notes.length, 1);
  assert.equal(keepBundle.notes[0].title, "Launch Checklist");
  assert.equal(keepBundle.notes[0].subfolderName, "Work");
  assert.match(keepBundle.notes[0].content, /- \[x\] Write parsers/);
  assert.match(keepBundle.notes[0].content, /- \[ \] Ship release/);

  const docsEntries = new Map([
    [
      "Takeout/Drive/Product Sync - Notes by Gemini.md",
      Buffer.from(
        [
          "# Product Sync - Notes by Gemini",
          "## Summary",
          "Discussed competitor import UX.",
          "## Suggested next steps",
          "- Build onboarding card",
          "## Transcript",
          "Chad: We need 1-click switch.",
          "Alex: Let us auto-detect local installs.",
        ].join("\n")
      ),
    ],
  ]);
  const docsBundle = await parseGoogleDocsEntries(docsEntries);
  assert.equal(docsBundle.notes.length, 1);
  assert.equal(docsBundle.notes[0].noteType, "meeting");
  assert.equal(docsBundle.notes[0].folderName, "Google Meet");
  assert.equal(JSON.parse(docsBundle.notes[0].transcript).length, 2);

  const gboard = parseGboardDictionaryText(
    "# Gboard Dictionary version:1\nen-US\tOpenWhispr\tow\nen-US\tKubernetes\t\n"
  );
  assert.deepEqual(gboard.dictionary, ["OpenWhispr", "Kubernetes"]);
  assert.deepEqual(gboard.snippets, [{ trigger: "ow", replacement: "OpenWhispr" }]);
});

test("Companion parsers cover macOS plist, MacWhisper, Obsidian/Markdown, and Generic formats", async () => {
  const {
    parseMacosTextReplacementsPlist,
    parseMacWhisperFile,
    parseMarkdownFolderEntries,
    parseGenericFile,
  } = await import("../../src/helpers/importers/sources/companionImporters.js");

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
    <plist version="1.0"><array>
      <dict><key>on</key><integer>1</integer><key>phrase</key><string>On my way!</string><key>shortcut</key><string>omw</string></dict>
      <dict><key>on</key><integer>0</integer><key>phrase</key><string>Disabled</string><key>shortcut</key><string>off</string></dict>
    </array></plist>`;
  const plistBundle = parseMacosTextReplacementsPlist(plist);
  assert.deepEqual(plistBundle.snippets, [{ trigger: "omw", replacement: "On my way!" }]);

  const mwSrt =
    "1\n00:00:01,000 --> 00:00:03,500\nAlice: Welcome everyone.\n\n2\n00:00:04,000 --> 00:00:06,000\nBob: Thanks!\n";
  const mwBundle = parseMacWhisperFile("standup.srt", mwSrt);
  assert.equal(mwBundle.notes.length, 1);
  assert.equal(mwBundle.notes[0].noteType, "meeting");
  assert.equal(JSON.parse(mwBundle.notes[0].transcript).length, 2);

  const obsEntries = new Map([
    [".obsidian/app.json", Buffer.from("{}")],
    [
      "Projects/Alpha/Spec.md",
      Buffer.from(
        "---\ntitle: Alpha Spec\ndate: 2026-07-01\n---\nLinks to [[Design Doc|the design]]."
      ),
    ],
  ]);
  const obsBundle = parseMarkdownFolderEntries(obsEntries, "Vault");
  assert.equal(obsBundle.notes.length, 1);
  assert.equal(obsBundle.notes[0].title, "Alpha Spec");
  assert.equal(obsBundle.notes[0].content, "Links to the design.");
  assert.equal(obsBundle.notes[0].subfolderName, "Projects / Alpha");

  const espanso = parseGenericFile(
    "base.yml",
    "matches:\n  - trigger: ':addr'\n    replace: '123 Main St'\n"
  );
  assert.deepEqual(espanso.snippets, [{ trigger: ":addr", replacement: "123 Main St" }]);
});

test("sanitizeArchivePath rejects zip-slip traversal and absolute paths", async () => {
  const { sanitizeArchivePath } = await import("../../src/helpers/importers/shared/zip.js");
  assert.equal(sanitizeArchivePath("../etc/passwd"), null);
  assert.equal(sanitizeArchivePath("foo/../../bar.md"), null);
  assert.equal(sanitizeArchivePath("/abs/path.md"), null);
  assert.equal(sanitizeArchivePath("C:\\windows\\system.ini"), null);
  assert.equal(sanitizeArchivePath("Notion/Sub/Note.md"), "Notion/Sub/Note.md");
});

test("Fireflies parser extracts summary, action items, attendees, and timed sentences", async () => {
  const { parseFirefliesEntries } =
    await import("../../src/helpers/importers/sources/additionalImporters.js");

  const meetingJson = JSON.stringify({
    id: "ff-123",
    title: "Weekly Sync",
    dateString: "2026-10-10T16:00:00Z",
    meeting_attendees: [
      { displayName: "Chad", email: "chad@example.com" },
      { displayName: "Alex", email: "alex@example.com" },
    ],
    summary: {
      overview: "Reviewed Q4 importer launch.",
      action_items: ["Add Fireflies support", "Test Otter exports"],
      keywords: ["importers", "onboarding"],
    },
    sentences: [
      { speaker_name: "Chad", text: "Let us add Fireflies.", start_time: 1.5, end_time: 4.0 },
      { speaker_name: "Alex", text: "Sounds great!", start_time: 4.5, end_time: 6.0 },
    ],
  });

  const bundle = await parseFirefliesEntries(
    new Map([["weekly-sync.json", Buffer.from(meetingJson)]])
  );
  assert.equal(bundle.notes.length, 1);
  const note = bundle.notes[0];
  assert.equal(note.title, "Weekly Sync");
  assert.equal(note.noteType, "meeting");
  assert.equal(note.folderName, "Fireflies");
  assert.match(note.content, /Reviewed Q4 importer launch/);
  assert.match(note.content, /- Add Fireflies support/);
  const transcript = JSON.parse(note.transcript);
  assert.equal(transcript.length, 2);
  assert.equal(transcript[0].speakerName, "Chad");
  assert.equal(transcript[0].speakerLocked, true);
  assert.equal(transcript[0].endTimestamp - transcript[0].timestamp, 2500);
  const participants = JSON.parse(note.participants);
  assert.equal(participants.length, 2);
});

test("Otter parser handles speaker+timestamp TXT headers, strips Otter footer, and cleans filename", async () => {
  const { parseOtterEntries } =
    await import("../../src/helpers/importers/sources/additionalImporters.js");

  const otterTxt = [
    "Chad  0:05",
    "Welcome to the design review.",
    "We are adding Otter support today.",
    "",
    "Alex  1:15",
    "Awesome, timestamps look clean.",
    "",
    "Transcribed by https://otter.ai",
  ].join("\n");

  const bundle = await parseOtterEntries(
    new Map([["Design Review_otter_ai.txt", Buffer.from(otterTxt)]])
  );
  assert.equal(bundle.notes.length, 1);
  const note = bundle.notes[0];
  assert.equal(note.title, "Design Review");
  assert.equal(note.noteType, "meeting");
  assert.equal(note.folderName, "Otter");
  assert.equal(note.content.includes("otter.ai"), false);
  const segments = JSON.parse(note.transcript);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].speakerName, "Chad");
  assert.equal(segments[1].speakerName, "Alex");
  assert.equal(segments[1].timestamp - segments[0].timestamp, 70_000);
});

test("Review regression suite: htmlToMarkdown, Keep ts=0, Otter summary/1-space, Fireflies HH:MM:SS, Generic JSON/CSV, Obsidian code blocks", async () => {
  const { htmlToMarkdown, parseSrtOrVtt } =
    await import("../../src/helpers/importers/shared/markdown.js");
  const { parseWisprFlowDictionaryCsv } =
    await import("../../src/helpers/importers/sources/wisprFlowImport.js");
  const { parseGenericFile, parseMarkdownFolderEntries } =
    await import("../../src/helpers/importers/sources/companionImporters.js");
  const { parseGoogleKeepEntries } =
    await import("../../src/helpers/importers/sources/googleImport.js");
  const { parseFirefliesEntries, parseOtterTxt } =
    await import("../../src/helpers/importers/sources/additionalImporters.js");

  // 1. htmlToMarkdown must not confuse <img>/<blockquote>/<link> with <i>/<b>/<li>.
  const html1 = htmlToMarkdown('<p><img src="pic.png">Hello <i>world</i></p>');
  assert.equal(html1.markdown, "Hello *world*");
  const html2 = htmlToMarkdown("<blockquote>Quote text</blockquote><p><b>Bold</b></p>");
  assert.equal(html2.markdown, "Quote text\n\n**Bold**");
  const html3 = htmlToMarkdown('<link rel="icon"><p>Intro</p><ul><li>First</li></ul>');
  assert.equal(html3.markdown, "Intro\n\n- First");

  // 2. WebVTT <v Speaker> tags preserved, prose colons not mistaken for speakers.
  const vttSegs = parseSrtOrVtt(
    "WEBVTT\n00:00:01.000 --> 00:00:03.000\n<v Alice>Hello team</v>\n\n00:00:04.000 --> 00:00:06.000\nRemember this very important rule here: always test"
  );
  assert.equal(vttSegs.length, 2);
  assert.equal(vttSegs[0].speakerName, "Alice");
  assert.equal(vttSegs[0].text, "Hello team");
  assert.equal(vttSegs[1].speakerName, undefined);

  const wfCsv = parseWisprFlowDictionaryCsv("phrase,replacement,created_at\nfoo,Bar,2026-01-01\n");
  assert.deepEqual(wfCsv.snippets, [{ trigger: "foo", replacement: "Bar" }]);

  // 5. Google Keep createdTimestampUsec: 0 falls back to userEditedTimestampUsec + handles BOM.
  const keepRes = parseGoogleKeepEntries(
    new Map([
      [
        "Keep/note.json",
        Buffer.from(
          "\uFEFF" +
            JSON.stringify({
              title: "Old Note",
              textContent: "Body",
              createdTimestampUsec: 0,
              userEditedTimestampUsec: 1754049600000000,
            })
        ),
      ],
    ])
  );
  assert.equal(keepRes.notes.length, 1);
  assert.match(keepRes.notes[0].createdAt, /^2025-08-01/);

  // 6. Fireflies HH:MM:SS CSV + empty meeting_attendees fallback + object action items.
  const ffRes = await parseFirefliesEntries(
    new Map([
      ["call.csv", Buffer.from("speaker,startTime,text\nChad,00:01:05,Hello\n")],
      [
        "call.json",
        Buffer.from(
          JSON.stringify({
            id: "ff-2",
            title: "Sync",
            meeting_attendees: [],
            participants: ["alice@example.com"],
            summary: { overview: "Done", action_items: [{ text: "Follow up" }] },
          })
        ),
      ],
    ])
  );
  assert.equal(ffRes.notes.length, 2);
  const ffJsonNote = ffRes.notes.find((n) => n.title === "Sync");
  assert.match(ffJsonNote.content, /- Follow up/);
  assert.equal(JSON.parse(ffJsonNote.participants)[0].email, "alice@example.com");

  // 7. Otter single-space speaker header + preamble summary preserved.
  const otter = parseOtterTxt(
    "SUMMARY\nKey launch decisions.\n\nChad 0:05\nLet us ship.\nAlex 0:20\nAgreed."
  );
  assert.match(otter.content, /Key launch decisions/);
  assert.equal(otter.segments.length, 2);
  assert.equal(otter.segments[1].timestamp - otter.segments[0].timestamp, 15_000);

  // 8. Generic single meeting JSON -> note (not snippets); 2-col word,frequency CSV -> dictionary.
  const genMeeting = parseGenericFile(
    "meeting.json",
    JSON.stringify({ title: "Retro", summary: "Went well.", transcript: "Chad: Great sprint." })
  );
  assert.equal(genMeeting.notes.length, 1);
  assert.equal(genMeeting.snippets.length, 0);

  const genDictCsv = parseGenericFile("words.csv", "word,frequency\nKubernetes,12\nParakeet,8\n");
  assert.deepEqual(genDictCsv.dictionary, ["Kubernetes", "Parakeet"]);
  assert.equal(genDictCsv.snippets.length, 0);

  // 9. Obsidian fenced code block preserved untouched & .trash skipped.
  const obsRes = parseMarkdownFolderEntries(
    new Map([
      [".trash/deleted.md", Buffer.from("Ignore")],
      [
        "Bash.md",
        Buffer.from("See [[Guide|the guide]].\n```bash\nif [[ $a || $b ]]; then echo ok; fi\n```"),
      ],
    ]),
    "Vault"
  );
  assert.equal(obsRes.notes.length, 1);
  assert.match(obsRes.notes[0].content, /if \[\[ \$a \|\| \$b \]\];/);
  assert.match(obsRes.notes[0].content, /See the guide\./);
});

test("PR audit regression fixes: Gboard v1 columns, Notion H1+_all.csv, Fireflies arrays/CSV, Otter preamble, HTML svg, Espanso multi-triggers", async () => {
  const { htmlToMarkdown } = await import("../../src/helpers/importers/shared/markdown.js");
  const { parseGboardDictionaryText } =
    await import("../../src/helpers/importers/sources/googleImport.js");
  const { parseNotionEntries } =
    await import("../../src/helpers/importers/sources/notionImport.js");
  const { parseFirefliesEntries, parseOtterTxt } =
    await import("../../src/helpers/importers/sources/additionalImporters.js");
  const { parseGenericFile, parseMacWhisperFile } =
    await import("../../src/helpers/importers/sources/companionImporters.js");

  // 1. Gboard v1 format: shortcut\tword\tlocale
  const gboard = parseGboardDictionaryText(
    "# Gboard Dictionary version:1\nbtw\tby the way\ten-US\n\tKubernetes\ten-US\nsig\tBest regards\ten-GB\n"
  );
  assert.deepEqual(gboard.dictionary, ["by the way", "Kubernetes", "Best regards"]);
  assert.deepEqual(gboard.snippets, [
    { trigger: "btw", replacement: "by the way" },
    { trigger: "sig", replacement: "Best regards" },
  ]);

  // 3. Notion prefers H1 title, _all.csv over filtered view CSV, and preserves non-wrapper top folders.
  const notion = parseNotionEntries(
    new Map([
      [
        "Work/Meetings abcdef1234567890abcdef1234567890.csv",
        Buffer.from("Name,Date\nOld,2025-01-01\n"),
      ],
      [
        "Work/Meetings abcdef1234567890abcdef1234567890_all.csv",
        Buffer.from("Name,Date,Attendees\nQ4: Roadmap / Launch?,2026-08-12,Alice <a@ex.com>\n"),
      ],
      [
        "Work/Meetings/Q4 Roadmap Launch 11111111111111111111111111111111.md",
        Buffer.from("# Q4: Roadmap / Launch?\n\nNotes body."),
      ],
    ])
  );
  assert.equal(notion.notes.length, 1);
  assert.equal(notion.notes[0].title, "Q4: Roadmap / Launch?");
  assert.equal(notion.notes[0].subfolderName, "Work / Meetings");
  assert.equal(notion.notes[0].createdAt, "2026-08-12 00:00:00");
  assert.equal(JSON.parse(notion.notes[0].participants)[0].email, "a@ex.com");

  // 4. Fireflies array bullets, object participants, and multi-meeting CSV.
  const ff = await parseFirefliesEntries(
    new Map([
      [
        "call.json",
        Buffer.from(
          JSON.stringify({
            id: "",
            title: "Design Review",
            participants: [{ name: "Bob", email: "bob@example.com" }],
            summary: { overview: "Summary", bullet_gist: ["Point A", "Point B"] },
          })
        ),
      ],
      [
        "batch.csv",
        Buffer.from(
          "Title,Date,Summary,Transcript\nStandup 1,2026-05-01,Shipped v1,Chad: Ready.\nStandup 2,2026-05-02,Shipped v2,Alex: Live.\n"
        ),
      ],
    ])
  );
  assert.equal(ff.notes.length, 3);
  const design = ff.notes.find((n) => n.title === "Design Review");
  assert.match(design.content, /- Point A\n- Point B/);
  assert.equal(JSON.parse(design.participants)[0].email, "bob@example.com");

  // 5. Otter preamble with clock-like headings doesn't split into bogus speakers.
  const otter = parseOtterTxt("Kickoff call 10:00\nDuration 05:00\n\nAlice  0:02\nHello team.");
  assert.equal(otter.segments.length, 1);
  assert.equal(otter.segments[0].speakerName, "Alice");
  assert.match(otter.content, /Kickoff call 10:00/);

  // 6. htmlToMarkdown strips <svg> contents and empty image-only links.
  const md = htmlToMarkdown(
    '<p>Hello</p><svg><title>Icon</title><text>Leak</text></svg><a href="https://ex.com"><img src="x.png"/></a>'
  );
  assert.equal(md.markdown, "Hello");

  // 7. Espanso YAML expands all triggers in `triggers` array.
  const espanso = parseGenericFile(
    "base.yml",
    'matches:\n  - triggers: [":hi", ":hello"]\n    replace: "Hello there!"\n'
  );
  assert.equal(espanso.snippets.length, 2);

  // 8. MacWhisper JSON with null start uses index fallback instead of 0.
  const mw = parseMacWhisperFile(
    "call.json",
    JSON.stringify({
      segments: [
        { start: null, text: "First" },
        { start: null, text: "Second" },
      ],
    })
  );
  const mwSegs = JSON.parse(mw.notes[0].transcript);
  assert.ok(mwSegs[1].timestamp > mwSegs[0].timestamp);
});
