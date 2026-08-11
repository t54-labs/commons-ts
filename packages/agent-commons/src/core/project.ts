import {caseFold} from "unicode-case-folding";

// Python 3.14 uses Unicode 16.0 for str.strip(), re \s, and str.casefold().
// JavaScript \s omits U+001C..U+001F and U+0085 but includes U+FEFF, so the
// whitespace class is written out rather than delegated to the JS runtime.
const PYTHON_314_WHITESPACE =
  "\\u0009-\\u000D\\u001C-\\u0020\\u0085\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000";
const PYTHON_314_TRIM = new RegExp(
  `^[${PYTHON_314_WHITESPACE}]+|[${PYTHON_314_WHITESPACE}]+$`,
  "gu",
);
const PYTHON_314_WHITESPACE_OR_UNDERSCORE = new RegExp(
  `[${PYTHON_314_WHITESPACE}_]+`,
  "gu",
);

// unicode-case-folding 1.1.1 follows Unicode 17.0. These characters acquired
// mappings after Python 3.14's Unicode 16.0 tables, where they are unassigned.
// Fold the surrounding chunks independently so those 28 code points stay
// unchanged while every Unicode 16.0 mapping still receives full case-folding.
const UNICODE_17_ONLY_CASE_FOLD = /[\uA7CE\uA7D2\uA7D4\u{16EA0}-\u{16EB8}]/gu;

function python314CaseFold(value: string): string {
  let folded = "";
  let offset = 0;
  for (const match of value.matchAll(UNICODE_17_ONLY_CASE_FOLD)) {
    const index = match.index;
    folded += caseFold(value.slice(offset, index));
    folded += match[0];
    offset = index + match[0].length;
  }
  return folded + caseFold(value.slice(offset));
}

export function trimProjectId(value: string): string {
  return String(value ?? "").replace(PYTHON_314_TRIM, "");
}

export function normalizeProjectKey(value: string): string {
  const cleaned = trimProjectId(value)
    .replace(PYTHON_314_WHITESPACE_OR_UNDERSCORE, "-")
    .replaceAll(/-+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  return python314CaseFold(cleaned);
}
