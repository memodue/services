/**
 * Slack user IDs allowed to run /memodue. Each seal spends from the service wallet.
 */
export function parseAllowlist(raw) {
  if (raw == null || String(raw).trim() === "") return new Set();
  return new Set(
    String(raw)
      .split(/[,\s]+/)
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

export function isAllowed(userId, allowedUsers) {
  if (!userId || typeof userId !== "string") return false;
  const set = allowedUsers instanceof Set ? allowedUsers : parseAllowlist(allowedUsers);
  return set.has(userId.trim());
}
