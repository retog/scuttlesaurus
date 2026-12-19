/**
 * Formulas for the read-aloud player: TeX between `\( … \)`, `\[ … \]`,
 * `$$ … $$` or `$ … $` becomes words ("y squared equals x cubed plus a x"),
 * so a note or article with math is not read out backslash by backslash.
 *
 * Only the common part of TeX is covered: operators and relations, powers and
 * indices, fractions and roots, Greek letters, font commands (`\mathbb{F}` is
 * just "F"), text and spacing. An unknown command is said by its name. The
 * words are English, like the player's other notes ("link to …", "image").
 *
 * @module
 */

/** What a command or sign says on its own; `""` says nothing. */
const WORDS: Record<string, string> = {
  // relations
  "=": "equals",
  "<": "is less than",
  ">": "is greater than",
  neq: "is not equal to",
  ne: "is not equal to",
  leq: "is less than or equal to",
  le: "is less than or equal to",
  geq: "is greater than or equal to",
  ge: "is greater than or equal to",
  approx: "is approximately",
  sim: "is similar to",
  equiv: "is congruent to",
  cong: "is congruent to",
  propto: "is proportional to",
  in: "in",
  notin: "not in",
  subset: "subset of",
  subseteq: "subset of",
  to: "to",
  rightarrow: "to",
  mapsto: "maps to",
  implies: "implies",
  Rightarrow: "implies",
  iff: "if and only if",
  Leftrightarrow: "if and only if",
  // operators
  "+": "plus",
  "-": "minus",
  "*": "times",
  "/": "over",
  pm: "plus or minus",
  mp: "minus or plus",
  times: "times",
  cdot: "times",
  div: "divided by",
  circ: "composed with",
  oplus: "x or",
  cup: "union",
  cap: "intersection",
  setminus: "minus",
  wedge: "and",
  land: "and",
  vee: "or",
  lor: "or",
  neg: "not",
  lnot: "not",
  forall: "for all",
  exists: "there exists",
  partial: "partial",
  nabla: "nabla",
  bmod: "mod",
  mod: "modulo",
  log: "log",
  ln: "natural log",
  exp: "exp",
  sin: "sine",
  cos: "cosine",
  tan: "tangent",
  max: "max",
  min: "min",
  gcd: "gcd",
  det: "det",
  // symbols
  infty: "infinity",
  emptyset: "the empty set",
  varnothing: "the empty set",
  ldots: "and so on",
  cdots: "and so on",
  dots: "and so on",
  prime: "prime",
  "%": "percent",
  "!": "factorial",
  "|": "",
  mid: "such that",
  langle: "",
  rangle: "",
  lvert: "",
  rvert: "",
  lVert: "",
  rVert: "",
  vert: "",
  hbar: "h bar",
  ell: "l",
  // spacing, sizing and grouping
  ",": "",
  ";": "",
  ":": "",
  quad: "",
  qquad: "",
  left: "",
  right: "",
  big: "",
  Big: "",
  bigg: "",
  Bigg: "",
  displaystyle: "",
  limits: "",
  nonumber: "",
  "{": "",
  "}": "",
};

const GREEK = [
  "alpha",
  "beta",
  "gamma",
  "delta",
  "epsilon",
  "varepsilon",
  "zeta",
  "eta",
  "theta",
  "vartheta",
  "iota",
  "kappa",
  "lambda",
  "mu",
  "nu",
  "xi",
  "pi",
  "varpi",
  "rho",
  "varrho",
  "sigma",
  "varsigma",
  "tau",
  "upsilon",
  "phi",
  "varphi",
  "chi",
  "psi",
  "omega",
];
for (const name of GREEK) {
  const base = name.replace(/^var/, "");
  WORDS[name] = base;
  if (!name.startsWith("var")) {
    WORDS[name[0].toUpperCase() + name.slice(1)] = `capital ${base}`;
  }
}

/** Font commands: their argument is said as it is (`\mathbb{F}` is "F"). */
const FONTS = new Set([
  "mathbb",
  "mathcal",
  "mathfrak",
  "mathscr",
  "mathrm",
  "mathbf",
  "mathit",
  "mathsf",
  "mathtt",
  "boldsymbol",
  "bm",
]);

/** Commands whose argument is words, read with its spaces. */
const TEXT = new Set([
  "text",
  "textrm",
  "textbf",
  "textit",
  "mbox",
  "operatorname",
]);

/** Decorations said after their argument: `\bar{x}` is "x bar". */
const AFTER: Record<string, string> = {
  bar: "bar",
  overline: "bar",
  hat: "hat",
  widehat: "hat",
  tilde: "tilde",
  widetilde: "tilde",
  vec: "vector",
  dot: "dot",
  ddot: "double dot",
};

/** Own entries only: a command named `constructor` is no word. */
function lookup(table: Record<string, string>, key: string) {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

type Tok =
  | { kind: "cmd"; name: string }
  | { kind: "char"; ch: string }
  | { kind: "text"; text: string };

function lex(tex: string): Tok[] {
  const out: Tok[] = [];
  for (let i = 0; i < tex.length; i++) {
    const ch = tex[i];
    if (ch === "\\") {
      const rest = tex.slice(i + 1);
      const name = /^[A-Za-z]+/.exec(rest)?.[0] ?? rest[0] ?? "";
      i += name.length;
      const arg = TEXT.has(name)
        ? /^\s*\{([^{}]*)\}/.exec(rest.slice(name.length))
        : null;
      if (arg) {
        out.push({ kind: "text", text: arg[1].trim() });
        i += arg[0].length;
      } else {
        out.push({ kind: "cmd", name });
      }
    } else if (!/\s/.test(ch)) {
      out.push({ kind: "char", ch });
    }
  }
  return out;
}

/** "square", "cube", "4th", "n-th" for `\sqrt[n]`. */
function rootName(n: string): string {
  if (n === "" || n === "2") return "square";
  if (n === "3") return "cube";
  if (!/^\d+$/.test(n)) return `${n}-th`;
  const teen = /1\d$/.test(n);
  const suffix = teen
    ? "th"
    : { "1": "st", "2": "nd", "3": "rd" }[n.at(-1)!] ?? "th";
  return n + suffix;
}

/** A part of more than one word gets a pause after it. */
function clause(words: string[]): string[] {
  return words.length > 1 ? [...words, ","] : words;
}

function power(exp: string[]): string[] {
  const e = exp.join(" ");
  if (e === "2") return ["squared"];
  if (e === "3") return ["cubed"];
  if (e === "prime") return ["prime"];
  if (e === "composed with") return ["degrees"]; // ^\circ
  if (e === "minus 1") return ["inverse"];
  return ["to the power", ...clause(exp)];
}

/** How deep groups may nest before a formula is given up on. */
const MAX_DEPTH = 64;

/** Turns lexed TeX into words; `pos` is shared so that groups can recurse. */
class Reader {
  pos = 0;
  depth = 0;
  constructor(readonly toks: Tok[]) {}

  /** The words of everything up to the end or the closing `until`. */
  sequence(until?: string): string[] {
    // Groups nest by recursion; a hostile note must not exhaust the stack.
    if (++this.depth > MAX_DEPTH) throw new RangeError("formula too deep");
    try {
      return this.#sequence(until);
    } finally {
      this.depth--;
    }
  }

  #sequence(until?: string): string[] {
    const words: string[] = [];
    while (this.pos < this.toks.length) {
      const t = this.toks[this.pos];
      if (until && t.kind === "char" && t.ch === until) {
        this.pos++;
        break;
      }
      words.push(...this.atom(words));
    }
    return words;
  }

  /** One argument: a `{group}` or a single token. */
  argument(): string[] {
    const t = this.toks[this.pos];
    if (!t) return [];
    if (t.kind === "char" && t.ch === "{") {
      this.pos++;
      return this.sequence("}");
    }
    // \frac12 is one half: an argument without braces is one digit.
    if (t.kind === "char" && /[0-9]/.test(t.ch)) {
      this.pos++;
      return [t.ch];
    }
    return this.atom([]);
  }

  peekChar(ch: string): boolean {
    const t = this.toks[this.pos];
    return t?.kind === "char" && t.ch === ch;
  }

  /** An optional `[…]` argument, as in `\sqrt[3]{x}`. */
  optional(): string[] | undefined {
    const t = this.toks[this.pos];
    if (t?.kind !== "char" || t.ch !== "[") return undefined;
    this.pos++;
    return this.sequence("]");
  }

  atom(before: string[]): string[] {
    const t = this.toks[this.pos++];
    if (t.kind === "text") return t.text ? [t.text] : [];
    if (t.kind === "char") return this.char(t.ch, before);
    return this.command(t.name);
  }

  char(ch: string, before: string[]): string[] {
    if (ch === "{") return this.sequence("}");
    if (ch === "^") return power(this.argument());
    if (ch === "_") return ["sub", ...clause(this.argument())];
    if (ch === "'") return ["prime"];
    if (ch === "(") {
      // f(x) is "f of x"; other brackets only group.
      const prev = this.toks[this.pos - 2];
      const of = before.length > 0 && prev?.kind === "char" &&
        /^[A-Za-z']$/.test(prev.ch);
      return of ? ["of"] : [];
    }
    if (ch === ")" || ch === "[" || ch === "]" || ch === "&") return [];
    if (ch === ",") return [","];
    if (/[0-9.]/.test(ch)) {
      // A number is said as one: its digits and decimal point together.
      let num = ch;
      while (true) {
        const n = this.toks[this.pos];
        if (n?.kind !== "char" || !/[0-9.]/.test(n.ch)) break;
        num += n.ch;
        this.pos++;
      }
      return [num];
    }
    const word = lookup(WORDS, ch);
    if (word !== undefined) return word ? [word] : [];
    return [ch];
  }

  command(name: string): string[] {
    if (name === "frac" || name === "dfrac" || name === "tfrac") {
      const num = this.argument();
      const den = this.argument();
      return [...clause(num), "over", ...clause(den)];
    }
    if (name === "sqrt") {
      const index = this.optional();
      const body = clause(this.argument());
      if (!index) return ["the square root of", ...body];
      return [`the ${rootName(index.join(" "))} root of`, ...body];
    }
    if (name === "sum" || name === "prod" || name === "int") {
      // Limits: \sum_{i=1}^{n} is "the sum from i equals 1 to n of".
      const what = { sum: "sum", prod: "product", int: "integral" }[name];
      let from: string[] | undefined;
      let to: string[] | undefined;
      while (true) {
        const t = this.toks[this.pos];
        if (t?.kind === "cmd" && t.name === "limits") {
          this.pos++;
        } else if (t?.kind === "char" && t.ch === "_" && !from) {
          this.pos++;
          from = this.argument();
        } else if (t?.kind === "char" && t.ch === "^" && !to) {
          this.pos++;
          to = this.argument();
        } else break;
      }
      if (!from && !to) return [`the ${what} of`];
      return [
        `the ${what}`,
        ...(from ? ["from", ...from] : []),
        ...(to ? ["to", ...to] : []),
        ", of",
      ];
    }
    if (name === "lim") {
      // \lim_{x \to 0} f is "the limit as x approaches 0, of f".
      if (this.peekChar("_")) {
        this.pos++;
        const under = this.argument().map((w) => w === "to" ? "approaches" : w);
        return ["the limit as", ...under, ", of"];
      }
      return ["the limit of"];
    }
    if (name === "log" && this.peekChar("_")) {
      this.pos++;
      return ["log base", ...this.argument(), "of"];
    }
    if (name === "pmod") return [", modulo", ...this.argument()];
    if (name === "binom") {
      const n = this.argument();
      const k = this.argument();
      return [...clause(n), "choose", ...clause(k)];
    }
    if (FONTS.has(name) || TEXT.has(name)) return this.argument();
    const after = lookup(AFTER, name);
    if (after) return [...this.argument(), after];
    if (name === "\\") return [","];
    if (/^[,;:! ]$/.test(name)) return []; // \, \; \: \! "\ " are spacing
    if (name === "begin" || name === "end") {
      this.argument(); // the environment's name
      return name === "end" ? [","] : [];
    }
    const word = lookup(WORDS, name);
    if (word !== undefined) return word ? [word] : [];
    return name ? [name] : [];
  }
}

/** One formula (without its delimiters) as words. */
export function texToWords(tex: string): string {
  let words: string[];
  try {
    words = new Reader(lex(tex)).sequence();
  } catch {
    return "(formula)";
  }
  return words.join(" ")
    .replace(/\s+,/g, ",")
    .replace(/,(\s*,)+/g, ",")
    .replace(/^[\s,]+|[\s,]+$/g, "")
    .replace(/\s{2,}/g, " ");
}

/**
 * Formulas in a text: display `\[ … \]` and `$$ … $$`, inline `\( … \)` and
 * `$ … $`. A `$ … $` counts only as in Pandoc: no blank just inside either
 * dollar and no digit right after the closing one, so "$5 and $10" stays
 * money; it is at most 300 characters long and on one line, so that a long
 * line of dollars costs no more than a short one.
 */
const MATH =
  /\\\[([\s\S]+?)\\\]|\$\$([\s\S]+?)\$\$|\\\(([\s\S]+?)\\\)|\$(?=[^\s$])((?:\\\$|[^$\n]){1,300}?)(?<=[^\s\\])\$(?!\d)/g;

/**
 * Something only TeX has: a command, a power or index, a sign, a digit. A
 * bracketed match with none of these but two words is prose.
 */
const TEX_LIKE = /[\\^_=+\-<>{}0-9]/;

/**
 * Whether a match is no formula after all: `\[citation needed\]` (an escaped
 * bracket in Markdown prose), or `$BTC/$ETH` and `$HOME/$USER` (cashtags and
 * shell variables, where the closing dollar opens the next word).
 */
function notMath(
  m: string,
  bracketed: string | undefined,
  dollar: string | undefined,
  after: string,
): boolean {
  if (
    bracketed !== undefined && !TEX_LIKE.test(bracketed) &&
    /[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(bracketed)
  ) return true;
  return dollar !== undefined && /[A-Za-z0-9_{]/.test(after) &&
    /[^A-Za-z0-9]$/.test(dollar) && m.length > 2;
}

/** The text with each formula replaced by what `say` makes of its TeX. */
function replaceMath(
  text: string,
  say: (tex: string, before: string, after: string) => string,
): string {
  return text.replace(
    MATH,
    (m, display, display2, inline, dollar, at: number, all: string) => {
      const before = all[at - 1] ?? "";
      const after = all[at + m.length] ?? "";
      if (notMath(m, display ?? inline, dollar, after)) return m;
      return say(display ?? display2 ?? inline ?? dollar, before, after);
    },
  );
}

/** The text with its formulas said as words. */
export function speakMath(text: string): string {
  // Set off from the words around, but not from a following comma or stop,
  // nor from emphasis or code marks, whose meaning hangs on what touches them.
  return replaceMath(text, (tex, before, after) => {
    const words = texToWords(tex);
    const pre = before && !/[\s*_~`(]/.test(before) ? " " : "";
    const post = after && !/[\s.,;:!?)*_~`'-]/.test(after) ? " " : "";
    return pre + words + post;
  });
}

/**
 * The text without its formulas, for telling its language: the player's
 * English words for them would make every text look a little like English.
 */
export function withoutMath(text: string): string {
  return replaceMath(text, () => " ");
}

/**
 * What is left as it is in Markdown: code (fenced or inline), which may hold
 * dollars but is no math, escaped dollars, link destinations and URLs.
 */
const UNTOUCHED =
  /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`|\\\$|\]\([^)\s]*\)|<[a-z][a-z0-9+.-]*:[^>\s]*>|\b(?:https?|nostr):[^\s<>()]+)/i;

/**
 * {@link speakMath} for Markdown, before it is lexed (Markdown would take
 * `\(` and `\[` as escapes and `_` as emphasis). Code, escaped dollars, link
 * destinations and URLs are left alone.
 */
export function speakMarkdownMath(markdown: string): string {
  return markdown.split(UNTOUCHED).map((part, i) =>
    i % 2 === 1 ? part : speakMath(part)
  ).join("");
}
