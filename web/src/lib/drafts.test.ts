/// <reference lib="deno.ns" />
import { assertEquals } from "@std/assert";
import {
  clearDraft,
  type DraftStorage,
  readDraft,
  writeDraft,
} from "./drafts.ts";

function memory(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

Deno.test("a written draft is read back under its key", () => {
  const s = memory();
  writeDraft("reply:abc", "half a sentence", s);
  assertEquals(readDraft("reply:abc", s), "half a sentence");
  assertEquals(readDraft("reply:other", s), "");
});

Deno.test("blank text and clearDraft remove the draft", () => {
  const s = memory();
  writeDraft("note", "text", s);
  writeDraft("note", "   ", s);
  assertEquals(s.map.size, 0);
  writeDraft("note", "text", s);
  clearDraft("note", s);
  assertEquals(readDraft("note", s), "");
});

Deno.test("a failing storage loses the draft quietly", () => {
  const broken: DraftStorage = {
    getItem: () => {
      throw new Error("denied");
    },
    setItem: () => {
      throw new Error("full");
    },
    removeItem: () => {
      throw new Error("denied");
    },
  };
  writeDraft("note", "text", broken);
  assertEquals(readDraft("note", broken), "");
});
