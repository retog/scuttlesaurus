/**
 * Tests of relays given up on: doubling exclusion, the cap, a stable
 * connection clearing the record, and the file across restarts.
 * @module
 */
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  MAX_EXCLUDE_MS,
  RELAY_HEALTH_FILE,
  RelayHealth,
} from "./relay_health.ts";

const R = "wss://dead.example/";
const MIN = 60_000;

Deno.test("relay health: each give-up in a row doubles the time out, up to a day", async () => {
  const health = await RelayHealth.open(undefined, 10 * MIN);
  const outs = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) =>
    health.giveUp(R, "connect timeout", 0).until / MIN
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
    const first = await RelayHealth.open(dir, 10 * MIN);
    first.giveUp(R, "gone", 0);
    first.giveUp(R, "gone", 0);
    await first.close();
    const second = await RelayHealth.open(dir, 10 * MIN);
    assertEquals(second.excluded(0).get(R)?.strikes, 2);
    assertEquals(second.giveUp(R, "gone", 0).until, 40 * MIN);
    await second.close();

    await Deno.writeTextFile(join(dir, RELAY_HEALTH_FILE), "{not json");
    const third = await RelayHealth.open(dir, 10 * MIN);
    assertEquals(third.excluded(0).size, 0);
    await Deno.writeTextFile(
      join(dir, RELAY_HEALTH_FILE),
      JSON.stringify({
        version: 1,
        relays: {
          [R]: { strikes: "x" },
          "wss://ok.example/": { strikes: 1, until: 5, error: "e" },
        },
      }),
    );
    const fourth = await RelayHealth.open(dir, 10 * MIN);
    assertEquals([...fourth.excluded(0).keys()], ["wss://ok.example/"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
