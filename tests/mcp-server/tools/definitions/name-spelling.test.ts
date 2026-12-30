/**
 * @fileoverview Tests for the plain-spelling helper for compound and protein names (#129).
 * @module mcp-server/tools/definitions/name-spelling.test
 */

import { describe, expect, it } from 'vitest';
import { plainSpelling } from '@/mcp-server/tools/definitions/name-spelling.js';

describe('plainSpelling', () => {
  it.each([
    ['α', 'Α', 'alpha'],
    ['β', 'Β', 'beta'],
    ['γ', 'Γ', 'gamma'],
    ['δ', 'Δ', 'delta'],
    ['ε', 'Ε', 'epsilon'],
    ['ζ', 'Ζ', 'zeta'],
    ['η', 'Η', 'eta'],
    ['θ', 'Θ', 'theta'],
    ['ι', 'Ι', 'iota'],
    ['κ', 'Κ', 'kappa'],
    ['λ', 'Λ', 'lambda'],
    ['μ', 'Μ', 'mu'],
    ['ν', 'Ν', 'nu'],
    ['ξ', 'Ξ', 'xi'],
    ['ο', 'Ο', 'omicron'],
    ['π', 'Π', 'pi'],
    ['ρ', 'Ρ', 'rho'],
    ['σ', 'Σ', 'sigma'],
    ['τ', 'Τ', 'tau'],
    ['υ', 'Υ', 'upsilon'],
    ['φ', 'Φ', 'phi'],
    ['χ', 'Χ', 'chi'],
    ['ψ', 'Ψ', 'psi'],
    ['ω', 'Ω', 'omega'],
  ])('spells out %s and %s as %s', (lower, upper, spelled) => {
    expect(plainSpelling(lower)).toBe(spelled);
    expect(plainSpelling(upper)).toBe(spelled);
  });

  it.each([
    ['final sigma', 'ς', 'sigma'],
    ['micro sign', 'µ', 'mu'],
    ['ohm sign', 'Ω', 'omega'],
    ['increment sign', '∆', 'delta'],
    ['beta symbol', 'ϐ', 'beta'],
    ['theta symbol', 'ϑ', 'theta'],
    ['upsilon with hook', 'ϒ', 'upsilon'],
    ['phi symbol', 'ϕ', 'phi'],
    ['pi symbol', 'ϖ', 'pi'],
    ['kappa symbol', 'ϰ', 'kappa'],
    ['rho symbol', 'ϱ', 'rho'],
    ['lunate sigma', 'ϲ', 'sigma'],
    ['capital theta symbol', 'ϴ', 'theta'],
    ['lunate epsilon', 'ϵ', 'epsilon'],
    ['mathematical italic beta', '\u{1D6FD}', 'beta'],
    ['mathematical bold capital delta', '\u{1D6AB}', 'delta'],
    ['double-struck gamma', 'ℽ', 'gamma'],
    ['superscript beta', 'ᵝ', 'beta'],
    ['subscript gamma', 'ᵧ', 'gamma'],
  ])('reads the %s as its letter', (_label, character, spelled) => {
    expect(plainSpelling(`x${character}-y`)).toBe(`x${spelled}-y`);
  });

  it.each([
    ['β-carotene', 'beta-carotene'],
    ['βcarotene', 'betacarotene'],
    ['17β-estradiol', '17beta-estradiol'],
    ['PGF2α', 'PGF2alpha'],
    ['Nε-acetyl-L-lysine', 'Nepsilon-acetyl-L-lysine'],
    ['1α,25-dihydroxyvitamin D3', '1alpha,25-dihydroxyvitamin D3'],
    ['5α,6β-epoxide', '5alpha,6beta-epoxide'],
    ['Δ9-THC', 'delta9-THC'],
    ['  Α-Tocopherol ', '  alpha-Tocopherol '],
    ['β-carotène', 'beta-carotène'],
    ['Δ⁹-THC', 'delta9-THC'],
    ['¹⁸F-FDG', '18F-FDG'],
    ['x⁰¹²³⁴⁵⁶⁷⁸⁹', 'x0123456789'],
    ['PGF₂α', 'PGF₂alpha'],
    ['Ca⁺ x⁻', 'Ca+ x-'],
    ['SO₄²⁻', 'SO₄2-'],
    ['α-Fe³⁺⁺-β', 'alpha-Fe3++-beta'],
  ])('rewrites the Greek letters, superscript digits and charge signs of %j', (name, spelled) => {
    expect(plainSpelling(name)).toBe(spelled);
  });

  it.each([
    ['plain ASCII', 'Alpha-Tocopherol, (2R)-'],
    ['a Latin sharp s', 'ß-carotene'],
    ['accented Latin letters', 'Café 17-Œstradiol Ångström'],
    ['the Latin letter alpha', 'ɑ-tocopherol'],
    ['a Cyrillic look-alike', 'аВ-x'],
    ['Chinese', '阿司匹林'],
    ['subscript digits', 'vitamin B₁₂'],
    ['ordinary signs and subscript signs', 'Ca+ x- x− ₊ ₋'],
    ['circled and fullwidth digits', '① １'],
    ['a non-breaking hyphen', 'beta‑carotene'],
    ['mathematical operators', '∂∇∑∏'],
    ['a unit sign that holds a mu', '5 ㎍'],
    ['accented Greek letters', 'άέϊΐ'],
    ['a lone surrogate', 'x\uD835'],
    ['an emoji', '🧪'],
    ['nothing', ''],
  ])('leaves %s as sent', (_label, name) => {
    expect(plainSpelling(name)).toBe(name);
  });
});
