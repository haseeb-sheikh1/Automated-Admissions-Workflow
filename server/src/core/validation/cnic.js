/** Normalize a Pakistani CNIC / Form-B to exactly 13 digits. */
export function normalizePakistaniCnic(value) {
  if (value === null || value === undefined) return null;
  const raw = String(value).trim();
  if (!raw || !/^[\d\s-]+$/.test(raw)) return null;
  const digits = raw.replace(/\D/g, '');
  return digits.length === 13 ? digits : null;
}

export function formatPakistaniCnic(value) {
  const digits = normalizePakistaniCnic(value);
  if (!digits) return null;
  return `${digits.slice(0, 5)}-${digits.slice(5, 12)}-${digits.slice(12)}`;
}

export function maskPakistaniCnic(value) {
  const digits = normalizePakistaniCnic(value);
  return digits ? `*********${digits.slice(-4)}` : 'unreadable';
}
