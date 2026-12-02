// Parse a hex byte list for the input line of a UART device (UartInput.jsx).
// Tokens are separated by spaces, commas or semicolons; each token is 1-2 hex digits with an
// optional 0x prefix: "41 42", "0x41, 0x42", "0d" -> [0x41, 0x42, 0x0D].
// Returns { bytes: [...] } or { error: "..." }.
export function parseHexBytes(input) {
  const tokens = String(input ?? '').split(/[\s,;]+/).filter(Boolean);
  if (!tokens.length) return { error: 'empty input' };
  const bytes = [];
  for (const t of tokens) {
    const m = /^(?:0x)?([0-9a-fA-F]{1,2})$/.exec(t);
    if (!m) return { error: `not a hex byte: "${t}" (1-2 hex digits, optional 0x)` };
    const v = parseInt(m[1], 16);
    if (v > 0xff) return { error: `larger than 0xFF: "${t}"` };
    bytes.push(v);
  }
  return { bytes };
}
