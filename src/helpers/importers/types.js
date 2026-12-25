// Only data supported by the local notes, dictionary and snippets stores.
export function createEmptyImportBundle(source, overrides = {}) {
  return { source, notes: [], dictionary: [], snippets: [], warnings: [], ...overrides };
}
