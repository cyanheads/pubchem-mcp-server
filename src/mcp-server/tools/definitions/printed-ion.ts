/**
 * @fileoverview Distinguish ion formulas PubChem reads as the same name (#131).
 * @module mcp-server/tools/definitions/printed-ion
 */

// PubChem /rest/pug/periodictable/JSON, Symbol column. A name like NADP⁺ is not a formula.
const ELEMENTS = new Set(
  'H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr Rf Db Sg Bh Hs Mt Ds Rg Cn Nh Fl Mc Lv Ts Og'.split(
    ' ',
  ),
);

/** Compare counts independently of order (PubChem lists sulfate as O4S-2).
 * Sticky matching stops at the first non-formula character instead of skipping it. */
function composition(formula: string) {
  const atoms = new Map<string, number>();
  let consumed = 0;
  for (const [token, symbol, digits] of formula.matchAll(/([A-Z][a-z]?)([0-9₀-₉]*)/gy)) {
    if (!symbol || !ELEMENTS.has(symbol)) return;
    const count = (atoms.get(symbol) ?? 0) + (digits ? Number(digits.normalize('NFKC')) : 1);
    if (!Number.isSafeInteger(count) || count < 1) return;
    atoms.set(symbol, count);
    consumed += token.length;
  }
  return consumed === formula.length ? atoms : undefined;
}

/** Recover case only when the element boundaries are unique. At each letter a symbol
 * can take one or two characters. Keep just one path, marking ties to avoid guessing
 * whether e.g. "co" means Co or CO. Exact casing takes priority in the caller. */
function recoverCase(formula: string) {
  // A single element has at most two letters. Don't re-segment acronyms like ATP as AtP.
  if (/^[A-Z]{3,}$/.test(formula)) return;
  const ambiguous = 3;
  const steps = new Uint8Array(formula.length + 1);
  steps[formula.length] = 1;
  for (let i = formula.length - 1; i >= 0; i--) {
    const first = formula.charAt(i).toUpperCase();
    const single = (ELEMENTS.has(first) || /[0-9₀-₉]/.test(first)) && steps[i + 1];
    const pair = steps[i + 2] && ELEMENTS.has(first + formula.charAt(i + 1).toLowerCase());
    if (single && pair) steps[i] = ambiguous;
    else if (single) steps[i] = single === ambiguous ? ambiguous : 1;
    else if (pair) steps[i] = steps[i + 2] === ambiguous ? ambiguous : 2;
  }
  if (!steps[0]) return;
  if (steps[0] === ambiguous) return null;
  let restored = '';
  for (let i = 0; i < formula.length; i++) {
    restored += formula.charAt(i).toUpperCase();
    if (steps[i] === 2) restored += formula.charAt(++i).toLowerCase();
  }
  return restored;
}

/** Only a simple formula with an explicit printed charge asserts a composition and
 * net charge. In other names the sign can be part of an abbreviation or a protein name. */
export function printedIon(name: string) {
  if (!/[⁰¹²³⁴-⁹⁺⁻⁽⁾−＋－﹢﹣₀-₉]/.test(name)) return;
  // A detached subscript still counts atoms. Never fold it into the charge.
  const compact = name.replace(/(?<!\p{Zs})\p{Zs}+(?=[₀-₉])/gu, '');
  const base = /^(?:[A-Za-z0-9₀-₉]+|\[[A-Za-z0-9₀-₉]+\]|\([A-Za-z0-9₀-₉]+\))/.exec(compact)?.[0];
  if (!base) return;
  const printed = compact.slice(base.length);
  if (/[^0-9⁰¹²³⁴-⁹⁺⁻⁽⁾−＋－﹢﹣()+\p{Zs}-]/u.test(printed)) return;
  const suffix = printed
    .normalize('NFKC')
    .replace(/−/g, '-')
    .replace(/\p{Zs}/gu, '');
  const wrapped = suffix.startsWith('(') && suffix.endsWith(')');
  const charge = wrapped ? suffix.slice(1, -1) : suffix;
  // PubChem indexes 2+, +2 and ++. Their plain spellings can all collide with other names.
  if (!/^(?:\d*[+-]|[+-]\d+|\+{2,}|-{2,})$/.test(charge)) return;
  const grouped = base.startsWith('[') || base.startsWith('(');
  let formula = grouped ? base.slice(1, -1) : base;
  let magnitude = charge.replace(/[+-]/g, '');
  if (!magnitude && charge.length > 1) magnitude = String(charge.length);
  // A plain digit following a subscript count is separate from it (SO₄2⁻).
  const attached = !grouped && !wrapped && !/^\p{Zs}/u.test(printed);
  if (attached && !magnitude && /[₀-₉][1-9]$/.test(formula)) {
    magnitude = formula.slice(-1);
    formula = formula.slice(0, -1);
  }
  const plain = `${base}${suffix}`;
  const exact = composition(formula);
  const canonical = exact ? formula : recoverCase(formula);
  if (canonical === undefined) return;
  if (canonical === null) return { ambiguous: true } as const;
  const atoms = exact ?? composition(canonical);
  if (!atoms) return;
  const positive = charge.includes('+');
  const direction = positive ? 1 : -1;
  const expected = Number(magnitude || '1') * direction;
  // A single element followed by a plain digit could mean either Ca²⁺ or O₂⁻.
  // Accept direct evidence for either reading, never choose one by adding parentheses.
  const ambiguous = attached && !magnitude && /^[A-Z][a-z]?[1-9]$/.test(canonical);
  const alternative = `${formula}(${magnitude}${positive ? '+' : '-'})`;
  return {
    plain,
    parenthesized:
      ambiguous || alternative === plain || alternative === name ? undefined : alternative,
    matches(row: { formula: string; charge: number }) {
      const neutral = row.formula.replace(/[+-]\d*$/, '');
      if (
        ambiguous &&
        row.charge === Number(formula.slice(-1)) * direction &&
        neutral === canonical.slice(0, -1)
      ) {
        return true;
      }
      if (row.charge !== expected) return false;
      const actual = composition(neutral);
      if (actual?.size !== atoms.size) return false;
      for (const [symbol, count] of atoms) if (actual.get(symbol) !== count) return false;
      return true;
    },
  };
}
