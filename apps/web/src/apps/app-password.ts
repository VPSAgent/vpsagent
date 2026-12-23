export const DEFAULT_VISITOR = "visitor";
/** The server has the same limits. */
export const PASSWORD_LENGTH = { min: 12, max: 72 };

/** Without letters and numbers that look alike. */
const CHARACTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const GROUPS = 4;
const GROUP_LENGTH = 5;

/** A password that is hard to guess and still easy to read out, like "k7mqa-x2hdp-…". */
export function suggestPassword(
  random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (bytes) => crypto.getRandomValues(bytes),
): string {
  // Bytes above this would make the first characters more likely than the others.
  const fair = 256 - (256 % CHARACTERS.length);
  let text = "";
  while (text.length < GROUPS * GROUP_LENGTH) {
    for (const byte of random(new Uint8Array(32))) {
      if (byte < fair) text += CHARACTERS[byte % CHARACTERS.length];
    }
  }
  return Array.from({ length: GROUPS }, (_, i) =>
    text.slice(i * GROUP_LENGTH, (i + 1) * GROUP_LENGTH),
  ).join("-");
}
