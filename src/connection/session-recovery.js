const MAX_ERROR_DEPTH = 8;

function inspectError(error, seen = new Set(), depth = 0) {
  if (error == null || depth >= MAX_ERROR_DEPTH || seen.has(error)) return [];
  if (typeof error !== "object" && typeof error !== "string") return [];
  if (typeof error === "string") return [error];
  seen.add(error);
  const parts = [];
  for (const key of ["message", "stack", "name", "statusCode", "data"]) {
    if (error[key] !== undefined) parts.push(`${key}: ${String(error[key])}`);
  }
  for (const key of ["output", "cause", "data", "error"]) {
    if (error[key] && typeof error[key] === "object") {
      parts.push(...inspectError(error[key], seen, depth + 1));
    }
  }
  return parts;
}

/**
 * Match the fatal Baileys retry-request failure seen when the persisted
 * Signal session is unusable. Do not discard a session for generic HTTP 500s.
 */
export function isBrokenSignalSessionRetryError(error) {
  const details = inspectError(error).join("\n").toLowerCase();
  return details.includes("bad-request") &&
    details.includes("sendretryrequest") &&
    details.includes("assertsessions") &&
    /(?:statuscode|status code)[^0-9]{0,12}500/.test(details);
}
