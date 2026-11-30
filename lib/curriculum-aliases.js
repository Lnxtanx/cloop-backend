/**
 * Shared board & grade normalization aliases across signup options and enrollment triggers.
 */

const BOARD_ALIAS_GROUPS = [
  ['CBSE', 'Central Board of Secondary Education'],
  ['ICSE', 'Indian Certificate of Secondary Education', 'Indian Certificate of Secondary Education (ICSE)'],
  ['IB', 'International Baccalaureate'],
  ['IGCSE', 'International General Certificate of Secondary Education', 'Cambridge Assessment (IGCSE)'],
  ['STATE', 'State Board', 'Other State Board'],
  ['KA_STATE', 'Karnataka State Board', 'Karnataka State Board (KSEAB)'],
  ['MH_STATE', 'Maharashtra State Board', 'Maharashtra State Board (MSBSHSE)'],
];

function uniqueStrings(items) {
  return [...new Set(items.map((x) => (x || '').trim()).filter(Boolean))];
}

/** Return known board name/code variants matching a board string. */
function getBoardAliases(boardInput) {
  const raw = String(boardInput || '').trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();

  for (const group of BOARD_ALIAS_GROUPS) {
    if (group.some((alias) => alias.toLowerCase() === lower)) {
      return uniqueStrings([raw, ...group]);
    }
  }
  if (lower.includes('icse') || lower.includes('indian certificate')) {
    return uniqueStrings([raw, ...BOARD_ALIAS_GROUPS[1]]);
  }
  if (lower.includes('cbse') || lower.includes('central board')) {
    return uniqueStrings([raw, ...BOARD_ALIAS_GROUPS[0]]);
  }
  return [raw];
}

function isIcseBoard(boardInput) {
  const lower = String(boardInput || '').toLowerCase();
  return lower.includes('icse') || lower.includes('indian certificate');
}

/** Return Class/Grade/numeric variants for a grade label (e.g. "Class 8" -> ["Class 8", "Grade 8", "8"]). */
function getGradeAliases(gradeInput) {
  const raw = String(gradeInput || '').trim();
  if (!raw) return [];
  const numMatch = raw.match(/\d+/);
  if (!numMatch) return [raw];
  const n = numMatch[0];
  return uniqueStrings([raw, `Class ${n}`, `Grade ${n}`, n]);
}

function extractGradeNumber(gradeName) {
  const match = String(gradeName || '').match(/\d+/);
  return match ? parseInt(match[0], 10) : 0;
}

function compareGradeNames(a, b) {
  const diff = extractGradeNumber(a) - extractGradeNumber(b);
  return diff !== 0 ? diff : String(a).localeCompare(String(b));
}

module.exports = {
  getBoardAliases,
  isIcseBoard,
  getGradeAliases,
  extractGradeNumber,
  compareGradeNames,
};
