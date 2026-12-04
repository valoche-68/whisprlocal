export const IMPORTED_LOCAL_PROVIDER_ID = "imported";
const IMPORTED_MODEL_PREFIX = IMPORTED_LOCAL_PROVIDER_ID + ":";
const NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,159}\.gguf$/i;

export function isImportedLocalModelFileName(name) {
  return typeof name === "string" && NAME_PATTERN.test(name);
}

export function isImportedLocalModelId(id) {
  return (
    typeof id === "string" &&
    id.startsWith(IMPORTED_MODEL_PREFIX) &&
    isImportedLocalModelFileName(id.slice(IMPORTED_MODEL_PREFIX.length))
  );
}
