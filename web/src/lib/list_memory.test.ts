/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import {
  forgetLists,
  LIMIT,
  listKey,
  recallList,
  rememberList,
} from "./list_memory.ts";

Deno.test("list memory: a list is recalled per history entry and reset key", () => {
  forgetLists();
  rememberList(listKey("e1", "following:x"), { rows: [1, 2, 3], end: false });
  assertEquals(recallList(listKey("e1", "following:x")), {
    rows: [1, 2, 3],
    end: false,
  });
  // Another entry, or the same entry with another reset key, is another list.
  assertEquals(recallList(listKey("e2", "following:x")), undefined);
  assertEquals(recallList(listKey("e1", "network:x")), undefined);
});

Deno.test("list memory: only the most recent lists are kept", () => {
  forgetLists();
  for (let i = 0; i <= LIMIT; i++) {
    rememberList(listKey(`e${i}`, 0), { rows: [i], end: true });
  }
  assertEquals(recallList(listKey("e0", 0)), undefined);
  assertEquals(recallList(listKey("e1", 0))?.rows, [1]);
  // Remembering again makes a list the newest.
  rememberList(listKey("e1", 0), { rows: [1, 2], end: true });
  rememberList(listKey("new", 0), { rows: [], end: true });
  assertEquals(recallList(listKey("e1", 0))?.rows, [1, 2]);
  assertEquals(recallList(listKey("e2", 0)), undefined);
});
