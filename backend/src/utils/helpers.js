function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalDate(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function getTodayString() {
  return formatLocalDate(new Date());
}

function getDateOffset(daysOffset) {
  const d = new Date();
  d.setDate(d.getDate() + daysOffset);
  return formatLocalDate(d);
}

function isValidDateString(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day);
  return (
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day
  );
}

function formatDisplayDate(dateStr) {
  if (!isValidDateString(dateStr)) return dateStr;
  const [y, m, d] = dateStr.trim().split('-').map(Number);
  const local = new Date(y, m - 1, d);
  return local.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function roundCurrency(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function parsePositiveInt(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

module.exports = {
  getTodayString,
  getDateOffset,
  isValidDateString,
  formatDisplayDate,
  roundCurrency,
  parsePositiveInt
};
