/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import { OpenError } from "./private_messages.ts";
import { RemoteSignerError } from "./remote_signer.ts";
import {
  describeFailure,
  forgetUnopened,
  isLasting,
  MAX_REMEMBERED,
  rememberedUnopened,
  rememberUnopened,
} from "./unopened.ts";

const ME = "a".repeat(64);

Deno.test("unopened: a signer that did not answer is not the gift wrap's fault", () => {
  for (const reason of ["timeout", "unreachable", "cancelled"] as const) {
    const error = new OpenError("decrypt-seal", "x", {
      cause: new RemoteSignerError("x", reason),
    });
    assertEquals(isLasting(error), false, reason);
  }
  // A signer app's error answer, a local key that fails, a forged seal.
  assertEquals(
    isLasting(
      new OpenError("decrypt-seal", "x", {
        cause: new RemoteSignerError("invalid MAC", "rejected"),
      }),
    ),
    true,
  );
  assertEquals(
    isLasting(new OpenError("decrypt-seal", "x", { cause: new Error("mac") })),
    true,
  );
  assertEquals(isLasting(new OpenError("seal", "x")), true);
});

Deno.test("unopened: a failure is described with its step and reason", () => {
  const failure = describeFailure(
    { id: "w1", created_at: 5 },
    new OpenError("seal", "The seal is not validly signed"),
  );
  assertEquals(failure, {
    id: "w1",
    createdAt: 5,
    step: "seal",
    reason: "The seal is not validly signed",
    lasting: true,
  });
});

Deno.test("unopened: lasting failures are remembered per identity, passing ones not", () => {
  forgetUnopened(ME);
  const base = { createdAt: 1, step: "decrypt-seal" as const, reason: "r" };
  rememberUnopened(ME, { ...base, id: "w1", lasting: true });
  rememberUnopened(ME, { ...base, id: "w2", lasting: false });
  assertEquals([...rememberedUnopened(ME).keys()], ["w1"]);
  assertEquals(rememberedUnopened("b".repeat(64)).size, 0);
  forgetUnopened(ME);
  assertEquals(rememberedUnopened(ME).size, 0);
});

Deno.test("unopened: only the newest are remembered", () => {
  forgetUnopened(ME);
  const base = {
    createdAt: 1,
    step: "seal" as const,
    reason: "r",
    lasting: true,
  };
  for (let i = 0; i <= MAX_REMEMBERED; i++) {
    rememberUnopened(ME, { ...base, id: `w${i}` });
  }
  const kept = rememberedUnopened(ME);
  assertEquals(kept.size, MAX_REMEMBERED);
  assertEquals(kept.has("w0"), false);
  assertEquals(kept.has(`w${MAX_REMEMBERED}`), true);
  forgetUnopened(ME);
});
