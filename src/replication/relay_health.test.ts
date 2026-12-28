/**
 * Tests of relays given up on: doubling exclusion, the cap, a stable
 * connection clearing the record, and the file across restarts.
 * @module
 */
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  FORGET_AFTER_MS,
  MAX_EXCLUDE_MS,
  RELAY_HEALTH_FILE,
  RelayHealth,
} from "./relay_health.ts";

const R = "wss://dead.example/";
const MIN = 60_000;

Deno.test("relay health: each give-up in a row doubles the time out, up to a day", async () => {
  const health = await RelayHealth.open(undefined, 10 * MIN);
  const outs = Array.from(
    { length: 9 },
    () => health.giveUp(R, "connect timeout", 0).until / MIN,
  );
  assertEquals(outs, [
    10,
    20,
    40,
    80,
    160,
    320,
    640,
    1280,
    MAX_EXCLUDE_MS / MIN,
  ]);
});

Deno.test("relay health: excluded only until its time is up", async () => {
  const health = await RelayHealth.open(undefined, 10 * MIN);
  health.giveUp(R, "gone", 1000);
  assertEquals([...health.excluded(1000 + 10 * MIN - 1).keys()], [R]);
  assertEquals(health.excluded(1000 + 10 * MIN).size, 0);
});

Deno.test("relay health: a stable connection starts the count over", async () => {
  const health = await RelayHealth.open(undefined, 10 * MIN);
  health.giveUp(R, "gone", 0);
  health.giveUp(R, "gone", 0);
  health.stable(R);
  assertEquals(health.giveUp(R, "gone", 0).until, 10 * MIN);
});

Deno.test("relay health: the record survives a restart; a damaged file is ignored", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const now = Date.now();
    const first = await RelayHealth.open(dir, 10 * MIN);
    first.giveUp(R, "gone", now);
    first.giveUp(R, "gone", now);
    await first.close();
    const second = await RelayHealth.open(dir, 10 * MIN);
    assertEquals(second.excluded(now).get(R)?.strikes, 2);
    assertEquals(second.giveUp(R, "gone", now).until, now + 40 * MIN);
    await second.close();

    await Deno.writeTextFile(join(dir, RELAY_HEALTH_FILE), "{not json");
    const third = await RelayHealth.open(dir, 10 * MIN);
    assertEquals(third.excluded(now).size, 0);
    await Deno.writeTextFile(
      join(dir, RELAY_HEALTH_FILE),
      JSON.stringify({
        version: 1,
        relays: {
          [R]: { strikes: "x" },
          "wss://ok.example/": { strikes: 1, until: now + 5, error: "e" },
        },
      }),
    );
    const fourth = await RelayHealth.open(dir, 10 * MIN);
    assertEquals([...fourth.excluded(now).keys()], ["wss://ok.example/"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("relay health: a give-up without a strike leaves out for the base time and keeps the count", async () => {
  const health = await RelayHealth.open(undefined, 10 * MIN);
  health.giveUp(R, "gone", 0);
  health.giveUp(R, "gone", 0);
  const quiet = health.giveUp(R, "offline", 0, false);
  assertEquals([quiet.strikes, quiet.until], [2, 10 * MIN]);
  assertEquals(health.giveUp(R, "gone", 0).until, 40 * MIN);
});

Deno.test("relay health: forgive ends time outs now and keeps the count", async () => {
  const health = await RelayHealth.open(undefined, 10 * MIN);
  health.giveUp(R, "gone", 0);
  assertEquals(health.forgive([R, "wss://unknown.example/"], 5), true);
  assertEquals(health.excluded(5).size, 0);
  assertEquals(health.forgive([R], 5), false);
  assertEquals(health.giveUp(R, "gone", 5).strikes, 2);
});

Deno.test("relay health: records whose time out ended two days ago are forgotten", async () => {
  const health = await RelayHealth.open(undefined, 10 * MIN);
  health.giveUp(R, "gone", 0);
  const later = 10 * MIN + FORGET_AFTER_MS + 1;
  assertEquals(health.giveUp("wss://other.example/", "x", later).strikes, 1);
  // R was forgotten: a new failure starts the count over.
  assertEquals(health.giveUp(R, "gone", later).strikes, 1);
});
