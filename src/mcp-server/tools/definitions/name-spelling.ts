/**
 * @fileoverview Puts a compound or protein name in the plain spelling PubChem indexes: Greek
 * letters spelled out ("beta-Carotene") and superscript digits and signs on the line ("Ca2+"). PubChem's
 * compound name lookup reads some Greek letters as a Latin one and no superscript digit at all, so
 * a name sent as printed can match nothing, or another compound (`δ-ALA` finds D-alanine).
 * @module mcp-server/tools/definitions/name-spelling
 */

/** English name of each letter, keyed by its lowercase form; U+2206 (increment) is the delta
 * look-alike NFKC leaves alone. */
const LETTER_NAMES: ReadonlyMap<string, string> = new Map([
  ['α', 'alpha'],
  ['β', 'beta'],
  ['γ', 'gamma'],
  ['δ', 'delta'],
  ['∆', 'delta'],
  ['ε', 'epsilon'],
  ['ζ', 'zeta'],
  ['η', 'eta'],
  ['θ', 'theta'],
  ['ι', 'iota'],
  ['κ', 'kappa'],
  ['λ', 'lambda'],
  ['μ', 'mu'],
  ['ν', 'nu'],
  ['ξ', 'xi'],
  ['ο', 'omicron'],
  ['π', 'pi'],
  ['ρ', 'rho'],
  ['σ', 'sigma'],
  ['ς', 'sigma'],
  ['τ', 'tau'],
  ['υ', 'upsilon'],
  ['φ', 'phi'],
  ['χ', 'chi'],
  ['ψ', 'psi'],
  ['ω', 'omega'],
]);

const SUPERSCRIPT_DIGIT = /[⁰¹²³⁴-⁹]/;

/**
 * `name` with each Greek letter replaced by its English name in lowercase (PubChem's lookups
 * ignore case) and superscript digits and charge signs in ASCII, so `Δ⁹-THC` reads `delta9-THC`. A
 * character counts as a Greek letter when Unicode NFKC folds it to one, which takes in the micro
 * and ohm signs and the symbol, mathematical, superscript, and subscript forms. Every other
 * character is kept as sent: subscript digits, which PubChem reads itself, and `ß` and accented
 * letters, since an accented Greek letter belongs to a Greek-language word, not to a chemical
 * prefix.
 */
export function plainSpelling(name: string): string {
  return name.replace(/[^\p{ASCII}]/gu, (character) => {
    if (character === '⁺') return '+';
    if (character === '⁻') return '-'; // NFKC gives U+2212, not the ASCII hyphen.
    const folded = character.normalize('NFKC').toLowerCase();
    return LETTER_NAMES.get(folded) ?? (SUPERSCRIPT_DIGIT.test(character) ? folded : character);
  });
}
