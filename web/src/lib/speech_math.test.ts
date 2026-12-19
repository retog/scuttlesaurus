/// <reference lib="deno.ns" />
/**
 * Formulas said as words by the read-aloud player.
 *
 * @module
 */
import { assertEquals } from "@std/assert";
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
