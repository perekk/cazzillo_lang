// PC-1500 keyboard matrix: 8 strobe rows (PA0-PA7 from the LH5810),
// 8 active-low sense bits per row, read through the CPU IN port.
// Layout follows the publicly documented matrix.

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
  row(".", "-", "OFF", "S", "F1", "W", "X", "ST"),
  row("1", "4", "7", "J", "F5", "U", "M", "0"),
  row(")", "L", "O", "K", "F6", "I", "(", "ENTER"),
  row("+", "*", "/", "D", "F2", "E", "C", "RCL"),
  row("=", "LEFT", "P", "F", "F3", "R", "V", "SPACE"),
  row("RIGHT", "MODE", "CL", "A", "DEF", "Q", "Z", "SML"),
  row("3", "6", "9", "G", "F4", "T", "B", "DOWN"),
];

export const ALL_KEYS: KeyDef[] = KEY_MATRIX.flat();
