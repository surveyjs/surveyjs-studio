// GUIDs in every form the old API parsed (its .NET Guid.Parse).

const HEX = "[0-9a-fA-F]";
const D_FORM = new RegExp(`^(${HEX}{8})-(${HEX}{4})-(${HEX}{4})-(${HEX}{4})-(${HEX}{12})$`);
const N_FORM = new RegExp(`^(${HEX}{8})(${HEX}{4})(${HEX}{4})(${HEX}{4})(${HEX}{12})$`);
const X_PART = (digits: number) => `0[xX](${HEX}{1,${digits}})`;
const X_FORM = new RegExp(
  `^\\{${X_PART(8)},${X_PART(4)},${X_PART(4)},\\{${Array.from({ length: 8 }, () => X_PART(2)).join(",")}\\}\\}$`,
);

/**
 * A GUID in any form the old API parsed (`D`, `N`, `{D}`, `(D)`, and the `{0x…,…}` form, any
 * letter case, surrounded by whitespace), as lower-case `D`; `null` when the text is none of them.
 */
export function parseGuid(text: string): string | null {
  const trimmed = text.trim();
  let match = D_FORM.exec(trimmed) ?? N_FORM.exec(trimmed);
  if (match === null && trimmed.length === 38) {
    const [open, close] = [trimmed[0], trimmed[37]];
    if ((open === "{" && close === "}") || (open === "(" && close === ")")) {
      match = D_FORM.exec(trimmed.slice(1, -1));
    }
  }
  if (match !== null) return match.slice(1).join("-").toLowerCase();
  const x = X_FORM.exec(trimmed.replace(/\s+/g, ""));
  if (x === null) return null;
  const [a, b, c, ...bytes] = x
    .slice(1)
    .map((part, index) => part.padStart(index === 0 ? 8 : index < 3 ? 4 : 2, "0"));
  const tail = bytes.join("");
  return `${a}-${b}-${c}-${tail.slice(0, 4)}-${tail.slice(4)}`.toLowerCase();
}
