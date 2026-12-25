// PC-1500 keyboard: electrical matrix and physical layout.
//
// Matrix: 8 strobe columns PA0-PA7 (LH5810 outputs), 8 active-low
// sense bits IN0-IN7 read through the CPU IN port, as in Sharp's
// service manual (key matrix, printed page 21). KEY_MATRIX[pa][in].
// The six reserve keys under the display are the ! " # $ % & cells;
// INS/DEL are the SHIFT legends of the cursor-right/left keys, and
// SPACE carries the ^ legend. ON/BREAK is not in the matrix.
//
// PHYSICAL_ROWS is the faceplate arrangement (photo/manual): QWERTY
// on the left, numeric pad on the right, reserve keys under the
// display. Each visual key presses the same matrix cell as before.

export interface KeyDef {
  id: string;
  label: string;
  bit: number;
}

function row(...labels: string[]): KeyDef[] {
  return labels.map((label, i) => ({ id: label, label, bit: 1 << i }));
}

export const KEY_MATRIX: KeyDef[][] = [
  row("2", "5", "8", "H", "SHIFT", "Y", "N", "UP"),
  row(".", "-", "OFF", "S", "!", "W", "X", "RSV"),
  row("1", "4", "7", "J", "%", "U", "M", "0"),
  row(")", "L", "O", "K", "&", "I", "(", "ENTER"),
  row("+", "*", "/", "D", '"', "E", "C", "RCL"),
  row("=", "LEFT", "P", "F", "#", "R", "V", "SPACE"),
  row("RIGHT", "MODE", "CL", "A", "DEF", "Q", "Z", "SML"),
  row("3", "6", "9", "G", "$", "T", "B", "DOWN"),
];

export const ALL_KEYS: KeyDef[] = KEY_MATRIX.flat();

export interface VisualKey {
  id: string;
  label: string;
  /** SHIFT legend printed above the key on the faceplate. */
  sub?: string;
  /** Relative width in key units. */
  w?: number;
  /** Colour group: alpha, pad, op, reserve, shift, cl, on. */
  kind?: string;
}

const k = (id: string, label = id, sub?: string, w?: number,
  kind?: string): VisualKey => ({ id, label, sub, w, kind });
const alpha = (s: string) => [...s].map((c) => k(c, c, undefined, 1, "alpha"));
const pad = (s: string) => [...s].map((c) => k(c, c, undefined, 1, "pad"));

export const PHYSICAL_ROWS: VisualKey[][] = [
  [
    k("DEF", "DEF", undefined, 1, "op"),
    k("!", "", "!", 1.4, "reserve"), k('"', "", '"', 1.4, "reserve"),
    k("#", "", "#", 1.4, "reserve"), k("$", "", "$", 1.4, "reserve"),
    k("%", "", "%", 1.4, "reserve"), k("&", "", "&", 1.4, "reserve"),
    k("SHIFT", "SHIFT", undefined, 1.2, "shift"),
    k("OFF", "OFF", undefined, 1, "op"),
    k("ON", "ON", "BREAK", 1, "on"),
  ],
  [
    ...alpha("QWERTYUIOP"), ...pad("789"),
    k("/", "/", "?", 1, "pad"), k("CL", "CL", "CA", 1, "cl"),
  ],
  [
    ...alpha("ASDFGHJKL"), ...pad("456"),
    k("*", "*", ":", 1, "pad"), k("MODE", "MODE", undefined, 1, "op"),
  ],
  [
    ...alpha("ZXCVBNM"),
    k("(", "(", "<", 1, "alpha"), k(")", ")", ">", 1, "alpha"),
    ...pad("123"),
    k("-", "-", "'", 1, "pad"), k("LEFT", "◀", "DEL", 1, "op"),
  ],
  [
    k("SML", "SML", undefined, 1, "op"),
    k("RSV", "⇕", undefined, 1, "op"),
    k("RCL", "RCL", undefined, 1, "op"),
    k("SPACE", "SPACE", "^", 2.2, "alpha"),
    k("DOWN", "↓", "π", 1, "op"), k("UP", "↑", "√", 1, "op"),
    k("ENTER", "ENTER", undefined, 2, "op"),
    k("0", "0", undefined, 1, "pad"),
    k(".", ".", ",", 1, "pad"), k("=", "=", "@", 1, "pad"),
    k("+", "+", ";", 1, "pad"), k("RIGHT", "▶", "INS", 1, "op"),
  ],
];
