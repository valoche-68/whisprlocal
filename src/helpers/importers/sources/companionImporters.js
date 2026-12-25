import path from "node:path";
import { load as loadYaml } from "js-yaml";
import { createEmptyImportBundle } from "../types.js";
import {
  normalizeDate,
  parseAttendees,
  parseCsv,
  parseJsonText,
  parseTranscriptToSegments,
  stripBom,
} from "../shared/csv.js";
import { deterministicUuid, shortHash } from "../shared/deterministicId.js";
import {
  buildTranscriptNoteRow,
  decodeHtmlEntities,
  parseMarkdownDocument,
  splitMeetingSummaryAndTranscript,
} from "../shared/markdown.js";
import {
  flattenFolderPath,
  isLikelyDictionaryTerm,
  mergeImportBundles,
  sanitizeDictionaryWords,
  sanitizeSnippets,
} from "../shared/sanitize.js";
import { loadSelectedEntries } from "../shared/zip.js";
export function parseMacosTextReplacementsPlist(xmlText) {
  const bundle = createEmptyImportBundle("macos-text-replacements");
  const src = stripBom(xmlText);
  // Match leaf <dict> elements only (no nested <dict>) so outer keys never leak in.
  const dictMatches = src.match(/<dict\b[^>]*>(?:(?!<dict\b)[\s\S])*?<\/dict>/gi) ?? [];
  const rawSnippets = [];

  for (const dict of dictMatches) {
    const kv = new Map();
    const pairRe =
      /<key>([\s\S]*?)<\/key>\s*(?:<(true|false)\s*\/>|<(string|integer)\b[^>]*>([\s\S]*?)<\/\3>)/gi;
    let m;
    while ((m = pairRe.exec(dict)) !== null) {
      const key = decodeHtmlEntities(m[1]).trim().toLowerCase();
      const val = m[2]
        ? m[2].toLowerCase() === "true"
          ? "1"
          : "0"
        : decodeHtmlEntities(m[4] ?? "").trim();
      kv.set(key, val);
    }
    if (kv.get("on") === "0") continue;
    const trigger = kv.get("shortcut") ?? "";
    const replacement = kv.get("phrase") ?? "";
    if (trigger && replacement) rawSnippets.push({ trigger, replacement });
  }

  bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
  return bundle;
}

// ─── 3. MacWhisper (Global Find & Replace JSON + Transcript JSON/SRT/VTT/MD) ──

export function parseMacWhisperFile(fileName, text, sourceKey = fileName) {
  const bundle = createEmptyImportBundle("macwhisper", { folderName: "MacWhisper" });
  const ext = path.extname(fileName).toLowerCase();

  if (ext === ".json") {
    let parsed;
    try {
      parsed = parseJsonText(text);
    } catch {
      throw Object.assign(new Error("Invalid JSON"), { code: "INVALID_JSON" });
    }

    // MacWhisper transcript JSON (`{ segments: [...], text }`)
    if (
      parsed &&
      !Array.isArray(parsed) &&
      (Array.isArray(parsed.segments) || typeof parsed.text === "string")
    ) {
      const anchorMs = Date.now();
      const segments = Array.isArray(parsed.segments)
        ? parsed.segments
            .filter((s) => s && typeof s.text === "string" && s.text.trim())
            .map((s, idx) => {
              const hasStart =
                s.start != null && s.start !== "" && Number.isFinite(Number(s.start));
              const hasEnd = s.end != null && s.end !== "" && Number.isFinite(Number(s.end));
              const startSec = hasStart ? Number(s.start) : null;
              const endSec = hasEnd ? Number(s.end) : null;
              return {
                text: s.text.trim(),
                source: "system",
                timestamp: anchorMs + (startSec != null ? Math.round(startSec * 1000) : idx),
                ...(endSec != null && startSec != null && endSec > startSec
                  ? { endTimestamp: anchorMs + Math.round(endSec * 1000) }
                  : {}),
                ...(s.speaker
                  ? {
                      speakerName: String(s.speaker).trim(),
                      speakerLocked: true,
                      speakerLockSource: "user",
                    }
                  : {}),
              };
            })
        : [];
      const content =
        String(parsed.text ?? "").trim() ||
        segments
          .map((s) => (s.speakerName ? `**${s.speakerName}:** ${s.text}` : s.text))
          .join("\n\n");
      if (content) {
        const title = path.basename(fileName, ext).trim() || "MacWhisper Transcript";
        const key = shortHash(`${sourceKey}|${content.slice(0, 120)}`);
        bundle.notes.push({
          clientNoteId: deterministicUuid("openwhispr-macwhisper", key),
          sourceFile: `macwhisper:${key}`,
          title,
          content,
          noteType: "meeting",
          folderName: "MacWhisper",
          subfolderName: null,
          transcript: segments.length > 0 ? JSON.stringify(segments) : null,
          participants: null,
          createdAt: null,
        });
        return bundle;
      }
    }

    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.replacements)
        ? parsed.replacements
        : Array.isArray(parsed?.items)
          ? parsed.items
          : [];
    const rawSnippets = [];
    const rawWords = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const from = String(item.find ?? item.original ?? item.from ?? item.search ?? "").trim();
      const to = String(item.replace ?? item.replacement ?? item.to ?? item.with ?? "").trim();
      if (from && to) {
        rawSnippets.push({ trigger: from, replacement: to });
        if (isLikelyDictionaryTerm(to)) rawWords.push(to);
      }
    }
    bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
    bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
    return bundle;
  }

  if (ext === ".srt" || ext === ".vtt") {
    const note = buildTranscriptNoteRow({
      sourceId: "macwhisper",
      folderName: "MacWhisper",
      fileName,
      sourceKey,
      rawText: text,
    });
    if (note) bundle.notes.push(note);
    return bundle;
  }

  return parseGenericFile(fileName, text, "macwhisper", "MacWhisper");
}

export async function importMacWhisperFiles(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(json|srt|vtt|md|markdown|csv|txt)$/i.test(rel),
  });
  const bundles = [];
  for (const [rel, buf] of entries.entries()) {
    bundles.push(parseMacWhisperFile(path.posix.basename(rel), buf.toString("utf8"), rel));
  }
  const merged = mergeImportBundles("macwhisper", bundles, "MacWhisper");
  merged.warnings.push(...warnings);
  return merged;
}

// ─── 4. Obsidian / Apple Notes / Local Markdown Folder ──────────────────────

function cleanObsidianSyntax(body) {
  // Preserve fenced code blocks and inline code spans untouched.
  const parts = String(body ?? "").split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(/!\[\[([^\]\r\n]+)\]\]/g, "")
        .replace(/\[\[([^\]|\r\n]+)\|([^\]\r\n]+)\]\]/g, "$2")
        .replace(/\[\[([^\]\r\n]+)\]\]/g, "$1");
    })
    .join("")
    .trim();
}

function isIgnoredVaultPath(rel) {
  const norm = rel.replace(/\\/g, "/").toLowerCase();
  return (
    norm.startsWith(".obsidian/") ||
    norm.includes("/.obsidian/") ||
    norm.startsWith(".trash/") ||
    norm.includes("/.trash/")
  );
}

export function parseMarkdownFolderEntries(entries, rootFolderName = "Markdown") {
  const bundle = createEmptyImportBundle("markdown-folder", { folderName: rootFolderName });
  const seenIds = new Set();

  for (const [rel, buf] of entries.entries()) {
    if (!/\.(md|markdown|txt)$/i.test(rel)) continue;
    if (isIgnoredVaultPath(rel)) continue;

    const { frontmatter, titleFromHeading, body } = parseMarkdownDocument(buf.toString("utf8"));
    const cleaned = cleanObsidianSyntax(body);
    if (!cleaned) continue;

    const ext = path.posix.extname(rel);
    const fileBase = path.posix.basename(rel, ext).trim();
    const title =
      (typeof frontmatter.title === "string" && frontmatter.title.trim()) ||
      fileBase ||
      titleFromHeading ||
      "Untitled";
    const createdAt = normalizeDate(
      frontmatter.created ?? frontmatter.created_at ?? frontmatter.date ?? null
    );
    const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
    const { isMeeting, content, transcriptSegments } = splitMeetingSummaryAndTranscript(
      cleaned,
      anchorMs
    );

    const dirSegments = rel.split("/").slice(0, -1).filter(Boolean);
    const { folderName, subfolderName } = flattenFolderPath(dirSegments, rootFolderName);

    const key = shortHash(`${rel}|${title}`);
    const clientNoteId = deterministicUuid("openwhispr-markdown", key);
    if (seenIds.has(clientNoteId)) continue;
    seenIds.add(clientNoteId);

    bundle.notes.push({
      clientNoteId,
      sourceFile: `markdown:${key}`,
      title,
      content,
      noteType: isMeeting ? "meeting" : "personal",
      folderName,
      subfolderName,
      transcript: transcriptSegments.length > 0 ? JSON.stringify(transcriptSegments) : null,
      participants: null,
      createdAt,
    });
  }

  return bundle;
}

export async function importMarkdownFolderPaths(selectedPaths) {
  const rootFolderName = "Markdown";
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(md|markdown|txt)$/i.test(rel) && !isIgnoredVaultPath(rel),
  });
  const bundle = parseMarkdownFolderEntries(entries, rootFolderName);
  bundle.warnings.push(...warnings);
  return bundle;
}

// ─── 5. Generic CSV / JSON / YAML / TXT / SRT / MD Universal Escape Hatch ───

export function parseGenericFile(
  fileName,
  text,
  sourceId = "generic",
  defaultFolderName = "Imported"
) {
  const bundle = createEmptyImportBundle(sourceId, { folderName: defaultFolderName });
  const ext = path.extname(fileName).toLowerCase();

  if (ext === ".plist") return parseMacosTextReplacementsPlist(text);
  // Espanso YAML (`matches: [{ trigger, replace }]`)
  if (ext === ".yml" || ext === ".yaml") {
    let parsed;
    try {
      parsed = loadYaml(stripBom(text));
    } catch {
      throw Object.assign(new Error("Invalid YAML"), { code: "INVALID_YAML" });
    }
    const matches = Array.isArray(parsed?.matches)
      ? parsed.matches
      : Array.isArray(parsed)
        ? parsed
        : [];
    const rawSnippets = [];
    for (const m of matches) {
      if (!m || typeof m !== "object") continue;
      const replacement = m.replace ?? m.replacement ?? "";
      if (Array.isArray(m.triggers) && m.triggers.length > 0) {
        for (const trigger of m.triggers) {
          rawSnippets.push({ trigger: trigger ?? "", replacement });
        }
      } else {
        rawSnippets.push({ trigger: m.trigger ?? "", replacement });
      }
    }
    bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
    return bundle;
  }

  if (ext === ".json") {
    let parsed;
    try {
      parsed = parseJsonText(text);
    } catch {
      throw Object.assign(new Error("Invalid JSON"), { code: "INVALID_JSON" });
    }

    const isNote = (item) =>
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      (typeof item.content === "string" ||
        typeof item.summary === "string" ||
        item.summary?.overview ||
        item.summary?.short_summary ||
        typeof item.transcript === "string" ||
        Array.isArray(item.sentences));

    const lists = ["words", "dictionary", "snippets", "replacements", "meetings", "notes"]
      .map((key) => parsed?.[key])
      .filter(Array.isArray);
    const items = Array.isArray(parsed)
      ? parsed
      : isNote(parsed)
        ? [parsed]
        : lists.length
          ? lists.flat()
          : null;

    if (items) {
      const rawWords = [];
      const rawSnippets = [];
      for (const item of items) {
        if (typeof item === "string") {
          rawWords.push(item);
          continue;
        }
        if (!item || typeof item !== "object") continue;

        if (isNote(item)) {
          const title = String(item.title ?? item.name ?? "Meeting").trim();
          const summary =
            typeof item.summary === "string"
              ? item.summary
              : String(item.summary?.overview ?? item.summary?.short_summary ?? "").trim();
          const rawTranscript =
            typeof item.transcript === "string"
              ? item.transcript
              : Array.isArray(item.sentences)
                ? item.sentences
                    .filter((s) => typeof s?.text === "string")
                    .map((s) => (s.speaker_name ? `${s.speaker_name}: ${s.text}` : s.text))
                    .join("\n")
                : "";
          const content =
            summary || (typeof item.content === "string" && item.content.trim()) || rawTranscript;
          if (!content) continue;
          const createdAt = normalizeDate(item.date ?? item.created_at ?? item.dateString ?? null);
          const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
          const segments = parseTranscriptToSegments(rawTranscript, anchorMs);
          const itemId = String(item.id ?? "").trim();
          const key =
            itemId || shortHash(`${title}|${createdAt ?? ""}|${content}|${rawTranscript}`);
          bundle.notes.push({
            clientNoteId: deterministicUuid(`openwhispr-${sourceId}`, key),
            sourceFile: `${sourceId}:${key}`,
            title,
            content,
            noteType: rawTranscript || item.summary ? "meeting" : "personal",
            folderName: defaultFolderName,
            subfolderName: null,
            transcript: segments.length > 0 ? JSON.stringify(segments) : null,
            participants: null,
            createdAt,
          });
          continue;
        }

        const trigger =
          item.keyword ??
          item.trigger ??
          item.from ??
          item.original ??
          item.find ??
          item.shortcut ??
          item.name ??
          "";
        const replacement =
          item.text ??
          item.replacement ??
          item.to ??
          item.with ??
          item.replace ??
          item.expansion ??
          item.phrase ??
          "";
        if (trigger && replacement && trigger !== replacement) {
          rawSnippets.push({ trigger, replacement });
        } else if (item.word || item.term) {
          rawWords.push(item.word ?? item.term);
        }
      }
      bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
      bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
      return bundle;
    }

    if (parsed && typeof parsed === "object") {
      const rawSnippets = Object.entries(parsed)
        .filter(([, v]) => typeof v === "string")
        .map(([trigger, replacement]) => ({ trigger, replacement }));
      bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
    }
    return bundle;
  }

  if (ext === ".srt" || ext === ".vtt") {
    const note = buildTranscriptNoteRow({
      sourceId,
      folderName: defaultFolderName,
      fileName,
      rawText: text,
    });
    if (note) bundle.notes.push(note);
    return bundle;
  }

  if (ext === ".md" || ext === ".markdown") {
    const entries = new Map([[fileName, Buffer.from(text, "utf8")]]);
    const mdBundle = parseMarkdownFolderEntries(entries, defaultFolderName);
    mdBundle.source = sourceId;
    return mdBundle;
  }

  if (ext === ".csv") {
    const { rows, warnings } = parseCsv(text);
    bundle.warnings.push(...warnings);
    if (rows.length === 0) return bundle;
    const headers = rows[0].map((h) =>
      h
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
    );

    const isSnippetHeader =
      headers.length >= 2 &&
      ["trigger", "shortcut", "abbreviation", "keyword", "from", "find", "name"].includes(
        headers[0]
      ) &&
      ["replacement", "expansion", "phrase", "text", "to", "replace", "content"].includes(
        headers[1]
      );

    // Prefer 2-column snippet tables (e.g. `name,content`) before classifying as notes.
    const hasNoteHeaders =
      !(headers.length === 2 && isSnippetHeader) &&
      headers.some((h) => ["summary", "content", "notes", "transcript", "body"].includes(h)) &&
      headers.some((h) => ["title", "name", "meeting", "meetingtitle", "date"].includes(h));

    if (hasNoteHeaders) {
      const titleIdx = headers.findIndex((h) =>
        ["title", "name", "meeting", "meetingtitle"].includes(h)
      );
      const summaryIdx = headers.findIndex((h) =>
        ["summary", "content", "notes", "body"].includes(h)
      );
      const txIdx = headers.findIndex((h) => ["transcript", "transcription"].includes(h));
      const dateIdx = headers.findIndex((h) =>
        ["date", "createdat", "created", "starttime"].includes(h)
      );
      const attIdx = headers.findIndex((h) => ["attendees", "participants"].includes(h));

      for (let i = 1; i < rows.length; i += 1) {
        const row = rows[i];
        const summary = summaryIdx >= 0 ? (row[summaryIdx] ?? "").trim() : "";
        const rawTx = txIdx >= 0 ? (row[txIdx] ?? "").trim() : "";
        const content = summary || rawTx;
        if (!content) continue;
        const title = (titleIdx >= 0 ? (row[titleIdx] ?? "").trim() : "") || "Untitled";
        const createdAt = dateIdx >= 0 ? normalizeDate(row[dateIdx]) : null;
        const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
        const segments = parseTranscriptToSegments(rawTx, anchorMs);
        const attendees = attIdx >= 0 ? parseAttendees(row[attIdx]) : [];
        const key = shortHash(`${fileName}|${title}|${createdAt ?? ""}|${content.slice(0, 80)}`);
        bundle.notes.push({
          clientNoteId: deterministicUuid(`openwhispr-${sourceId}`, key),
          sourceFile: `${sourceId}:${key}`,
          title,
          content,
          noteType: segments.length > 0 ? "meeting" : "personal",
          folderName: defaultFolderName,
          subfolderName: null,
          transcript: segments.length > 0 ? JSON.stringify(segments) : null,
          participants: attendees.length > 0 ? JSON.stringify(attendees) : null,
          createdAt,
        });
      }
      return bundle;
    }

    const isDictionaryHeader =
      !isSnippetHeader && ["word", "words", "term", "vocabulary"].includes(headers[0]);
    const startRow = isSnippetHeader || isDictionaryHeader ? 1 : 0;

    const rawWords = [];
    const rawSnippets = [];
    for (let i = startRow; i < rows.length; i += 1) {
      const col0 = (rows[i][0] ?? "").trim();
      const col1 = (rows[i][1] ?? "").trim();
      if (isDictionaryHeader) {
        if (col0) rawWords.push(col0);
      } else if (col0 && col1) {
        rawSnippets.push({ trigger: col0, replacement: col1 });
      } else if (col0) {
        rawWords.push(col0);
      }
    }
    bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
    bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
    return bundle;
  }

  // Plain TXT: one word per line (or `trigger\treplacement`)
  const rawWords = [];
  const rawSnippets = [];
  for (const rawLine of stripBom(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.includes("\t")) {
      const [trigger, replacement] = line.split("\t").map((s) => s.trim());
      if (trigger && replacement) rawSnippets.push({ trigger, replacement });
    } else {
      rawWords.push(line);
    }
  }
  bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
  bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
  return bundle;
}

export async function importGenericFiles(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(csv|json|yml|yaml|txt|md|markdown|srt|vtt|plist)$/i.test(rel),
  });
  const bundles = [];
  for (const [rel, buf] of entries.entries()) {
    bundles.push(parseGenericFile(path.posix.basename(rel), buf.toString("utf8")));
  }
  const merged = mergeImportBundles("generic", bundles, "Imported");
  merged.warnings.push(...warnings);
  return merged;
}
