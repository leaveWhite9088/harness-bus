// Normalize CLI-reported model strings for human display, receipts, and stats.
// Never pass this normalized label back to ACP session/set_config_option (raw IDs stay intact).
export function displayModelLabel(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.startsWith('[') && s.endsWith(']')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[1] === 'string' && parsed[1].trim()) {
        return parsed[1].trim();
      }
    } catch {
      // Keep non-JSON bracketed strings untouched.
    }
  }
  return s;
}
