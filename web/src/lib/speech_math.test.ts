/// <reference lib="deno.ns" />
/**
 * Formulas said as words by the read-aloud player.
 *
 * @module
 */
import { assert, assertEquals } from "@std/assert";
import {
  speakMarkdownMath,
  speakMath,
  texToWords,
  withoutMath,
} from "./speech_math.ts";
import { markdownSpeechText, noteSpeechText } from "./speech_text.ts";

const nameOf = () => "someone";

Deno.test("common TeX becomes words", () => {
  const cases: [string, string][] = [
    [
      "y^2 = x^3 + ax + b \\pmod{p}",
      "y squared equals x cubed plus a x plus b, modulo p",
    ],
    ["4a^3 + 27b^2 \\neq 0", "4 a cubed plus 27 b squared is not equal to 0"],
    ["\\mathbb{F}_p", "F sub p"],
    ["\\frac{a+b}{2}", "a plus b, over 2"],
    ["\\sqrt{x}", "the square root of x"],
    ["\\sqrt[3]{x}", "the cube root of x"],
    ["O(\\sqrt{p})", "O of the square root of p"],
    ["e^{i\\pi} + 1 = 0", "e to the power i pi, plus 1 equals 0"],
    ["\\alpha \\leq \\Omega", "alpha is less than or equal to capital omega"],
    ["f^{-1}", "f inverse"],
    ["x_{n+1}", "x sub n plus 1"],
    ["\\bar{x}", "x bar"],
    ["\\text{if } x > 0", "if x is greater than 0"],
    ["\\sum_{i=1}^{n} i", "the sum from i equals 1 to n, of i"],
    ["\\int f", "the integral of f"],
    ["3.14", "3.14"],
    ["\\, \\quad x", "x"],
    ["\\unknown x", "unknown x"],
    ["\\constructor", "constructor"],
  ];
  for (const [tex, words] of cases) assertEquals(texToWords(tex), words, tex);
});

Deno.test("all four delimiters are found, money is not math", () => {
  assertEquals(
    speakMath("so \\(x^2\\) and \\[y^2\\]."),
    "so x squared and y squared.",
  );
  assertEquals(speakMath("$$a = b$$ and $c$, done"), "a equals b and c, done");
  assertEquals(
    speakMath("It costs $5 and $10 today"),
    "It costs $5 and $10 today",
  );
  assertEquals(speakMath("pay $ 3 $ now"), "pay $ 3 $ now");
  assertEquals(speakMath("Q \\(= kP\\)"), "Q equals k P");
});

Deno.test("a note is read with its formulas said", () => {
  assertEquals(
    noteSpeechText("Points \\((x,y)\\) and \\(\\mathcal{O}\\).", nameOf),
    "Points x, y and O.",
  );
});

Deno.test("in Markdown, formulas are said and code is left alone", () => {
  const md = "The law \\(a_1 + a_2\\) holds.\n\n`$x$` stays\n\n```\n$y$\n```";
  assertEquals(
    speakMarkdownMath(md),
    "The law a sub 1 plus a sub 2 holds.\n\n`$x$` stays\n\n```\n$y$\n```",
  );
  assertEquals(markdownSpeechText("Let $x_1$ be *small*.", nameOf), [
    "Let x sub 1 be small.",
  ]);
});

Deno.test("formulas do not count for telling the language", () => {
  assertEquals(withoutMath("Sei \\(x \\in A\\) gegeben"), "Sei   gegeben");
});

Deno.test("review: Markdown is said once, code and escapes stay", () => {
  assertEquals(
    markdownSpeechText("Text `a $b` and $c$ and `d$` end", nameOf),
    ["Text a $b and c and d$ end"],
  );
  assertEquals(markdownSpeechText("Literal \\$x\\$ here", nameOf), [
    "Literal $x$ here",
  ]);
  assertEquals(markdownSpeechText("**$x$** bold and *$y$*", nameOf), [
    "x bold and y",
  ]);
  assertEquals(
    markdownSpeechText("[link $x$](https://e.com/$y$)", nameOf),
    ["link x"],
  );
});

Deno.test("review: hostile nesting does not crash", () => {
  const deep = "\\(" + "{".repeat(5000) + "x\\)";
  assertEquals(noteSpeechText(deep, nameOf), "(formula)");
});

Deno.test("review: cashtags, shell variables and prose brackets stay", () => {
  assertEquals(speakMath("$BTC/$ETH ratio"), "$BTC/$ETH ratio");
  assertEquals(speakMath("echo $HOME/$USER"), "echo $HOME/$USER");
  assertEquals(speakMath("$BTC,$ETH"), "$BTC,$ETH");
  assertEquals(
    speakMarkdownMath("Footnote \\[citation needed\\]"),
    "Footnote \\[citation needed\\]",
  );
  assertEquals(speakMath("so \\(x\\) and \\((x,y)\\)"), "so x and x, y");
  assertEquals(
    speakMath("$5 or $6, $20,000 and $30k"),
    "$5 or $6, $20,000 and $30k",
  );
  assertEquals(speakMath("and $x$ and $y$."), "and x and y.");
});

Deno.test("review: URLs in notes are not searched for formulas", () => {
  assertEquals(
    noteSpeechText("see https://e.com/$y$ and $z^2$", nameOf),
    "see (link to e.com) and z squared",
  );
});

Deno.test("review: a long line of dollars is fast", () => {
  // The time is compared with that of a line a quarter as long rather than
  // with a fixed limit, which a slow or busy CI runner can overrun. Linear
  // work takes about four times as long; the quadratic backtracking this
  // guards against, sixteen times. The fastest of a few runs evens out noise,
  // but a busy runner still overran a limit of 8 (8.2x, run 52011764618), so
  // the limit sits between the two, with room on both sides.
  const fastest = (dollars: number) => {
    const text = "$" + "\\$".repeat(dollars);
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      speakMath(text);
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };
  fastest(1000); // warm up the JIT
  const ratio = fastest(20000) / Math.max(fastest(5000), 0.5);
  assert(ratio < 12, `4× the dollars took ${ratio.toFixed(1)}× as long`);
});

Deno.test("review: better wordings", () => {
  const cases: [string, string][] = [
    ["\\frac12", "1 over 2"],
    ["\\lim_{x\\to0} f(x)", "the limit as x approaches 0, of f of x"],
    ["f'(x)", "f prime of x"],
    ["\\sqrt[4]{x}", "the 4th root of x"],
    ["\\sqrt[n]{x}", "the n-th root of x"],
    ["\\sqrt[2]{x}", "the square root of x"],
    ["\\log_2 n", "log base 2 of n"],
    ["\\langle x \\rangle", "x"],
    ["\\hbar", "h bar"],
  ];
  for (const [tex, words] of cases) assertEquals(texToWords(tex), words, tex);
  assertEquals(speakMath("the $x$'s and $f$-vector"), "the x's and f-vector");
});
