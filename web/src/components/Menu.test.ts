/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { clampShift, nextEnabled } from "./Menu.tsx";

Deno.test("nextEnabled: moves over disabled items and wraps around", () => {
  const disabled = [false, true, false];
  assertEquals(nextEnabled(disabled, -1, 1), 0); // Home / first
  assertEquals(nextEnabled(disabled, 0, 1), 2); // skips the disabled one
  assertEquals(nextEnabled(disabled, 2, 1), 0); // wraps
  assertEquals(nextEnabled(disabled, 0, -1), 2); // End / wraps backwards
  assertEquals(nextEnabled(disabled, 2, -1), 0);
});

Deno.test("nextEnabled: -1 when every item is disabled", () => {
  assertEquals(nextEnabled([true, true], -1, 1), -1);
  assertEquals(nextEnabled([], -1, 1), -1);
});

Deno.test("clampShift: keeps the list on screen at the left edge", () => {
  assertEquals(clampShift(100, 324, 380, 8), 0); // fits
  assertEquals(clampShift(-40, 184, 380, 8), 48); // moved right
  assertEquals(clampShift(-40, 360, 380, 8), 12); // capped at the right margin
});
