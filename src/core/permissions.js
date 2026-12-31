export function isOwner(sender, ownerNumbers) {
  if (!ownerNumbers) return false;
  const normalized = String(sender || "").replace(/\D/g, "");
  const owners = Array.isArray(ownerNumbers) ? ownerNumbers : [ownerNumbers];
  return owners.some(owner => normalized === String(owner || "").replace(/\D/g, ""));
}
