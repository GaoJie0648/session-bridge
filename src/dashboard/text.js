// 東亞全形字元在終端占兩格；範圍取常見的 CJK、韓文、全形符號與 emoji
const WIDE = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
  [0xa000, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe30, 0xfe4f], [0xff00, 0xff60],
  [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
];
const ZERO = [[0x0300, 0x036f], [0x200b, 0x200f], [0xfe00, 0xfe0f]];
const ELLIPSIS = '…';

const inRanges = (code, ranges) => ranges.some(([low, high]) => code >= low && code <= high);

const charWidth = (char) => {
  const code = char.codePointAt(0);
  if (inRanges(code, ZERO)) return 0;
  return inRanges(code, WIDE) ? 2 : 1;
};

// 標題與對話內容來自 session 檔，控制字元（含 ANSI 跳脫序列的 ESC）一律換成空白，避免改寫終端畫面
export const sanitize = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');

export const displayWidth = (text) => [...String(text)].reduce((sum, char) => sum + charWidth(char), 0);

const take = (text, width) => {
  const chars = [];
  let used = 0;
  for (const char of text) {
    const next = charWidth(char);
    if (used + next > width) break;
    chars.push(char);
    used += next;
  }
  return { text: chars.join(''), width: used };
};

/** 依顯示寬度截斷（尾端加 …）或補空白到剛好 width 格，保留原本的空白 */
export const clip = (text, width) => {
  if (width <= 0) return '';
  const clean = sanitize(text);
  const whole = displayWidth(clean);
  if (whole <= width) return clean + ' '.repeat(width - whole);
  const head = take(clean, width - 1);
  return head.text + ELLIPSIS + ' '.repeat(width - 1 - head.width);
};

/** 依顯示寬度折行，保留原本的換行 */
export const wrap = (text, width) => sanitizeLines(text).flatMap((line) => {
  const rows = [];
  let rest = line;
  while (displayWidth(rest) > width) {
    const head = take(rest, width);
    if (!head.text) break;
    rows.push(head.text);
    rest = rest.slice(head.text.length);
  }
  return [...rows, rest];
});

/** 先壓成單行再 clip，用於標題等欄位 */
export const fit = (text, width) => clip(sanitize(text).replace(/\s+/g, ' ').trim(), width);

const sanitizeLines = (text) => String(text ?? '').split(/\r?\n/).map((line) => sanitize(line).trimEnd());
