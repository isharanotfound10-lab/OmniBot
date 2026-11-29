export function isOwner(sender, ownerNumber) {
  if (!ownerNumber) return false;
  const normalized = String(sender || "").replace(/\D/g, "");
  return normalized === ownerNumber;
}
