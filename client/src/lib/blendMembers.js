const MEMBER_TONES = [
  'blend-tone-signal',
  'blend-tone-coral',
  'blend-tone-amber',
  'blend-tone-indigo',
  'blend-tone-emerald',
  'blend-tone-violet',
];

export function getMemberInitials(username) {
  const clean = String(username ?? '').trim();
  if (!clean) return '?';
  const parts = clean
    .split(/[\s._-]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    const first = [...parts[0]][0] || '';
    const second = [...parts[1]][0] || '';
    return `${first}${second}`.toUpperCase();
  }
  const chars = [...parts[0]];
  return chars.slice(0, 2).join('').toUpperCase() || '?';
}

export function getMemberTone(userId, username = '') {
  const numeric = Number(userId);
  if (Number.isInteger(numeric) && numeric > 0) {
    return MEMBER_TONES[numeric % MEMBER_TONES.length];
  }
  const text = String(username ?? '');
  let hash = 0;
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return MEMBER_TONES[hash % MEMBER_TONES.length];
}

export function normalizeBlendMembers(playlist, { maxVisible = 3 } = {}) {
  const rawList = Array.isArray(playlist?.blend_members) ? playlist.blend_members : [];
  const seen = new Set();
  const members = [];

  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const userId = Number(entry.user_id);
    const username = typeof entry.username === 'string' ? entry.username.trim() : '';
    if (!Number.isInteger(userId) || userId <= 0 || !username) continue;
    if (seen.has(userId)) continue;
    seen.add(userId);
    members.push({
      user_id: userId,
      username,
      initials: getMemberInitials(username),
      tone: getMemberTone(userId, username),
    });
  }

  const limit = Math.max(0, Number.isFinite(Number(maxVisible)) ? Math.floor(Number(maxVisible)) : 3);
  const visible = limit > 0 ? members.slice(0, limit) : [];
  const overflowCount = Math.max(0, members.length - visible.length);
  const names = members.map((m) => m.username).join(', ');
  const accessibleLabel = members.length > 0
    ? `Blend members: ${names}`
    : '';

  return {
    members,
    visible,
    overflowCount,
    accessibleLabel,
  };
}
