/// <reference lib="deno.ns" />
import { assert, assertFalse } from "@std/assert";
import { isStaleClientWorker } from "./pwa.ts";

const ORIGIN = "https://n.example";
const APP = `${ORIGIN}/app/`;

Deno.test("a worker that says it is the client's is unregistered elsewhere", () => {
  assert(isStaleClientWorker(
    {
      scope: `${ORIGIN}/`,
      scriptUrl: `${ORIGIN}/sw.js`,
      answeredAsClient: true,
    },
    ORIGIN,
    APP,
  ));
  assertFalse(isStaleClientWorker(
    { scope: APP, scriptUrl: `${APP}sw.js`, answeredAsClient: true },
    ORIGIN,
    APP,
  ));
});

Deno.test("a site's own /sw.js is kept", () => {
  assertFalse(isStaleClientWorker(
    {
      scope: `${ORIGIN}/`,
      scriptUrl: `${ORIGIN}/sw.js`,
      answeredAsClient: false,
      scriptStatus: 200,
    },
    ORIGIN,
    APP,
  ));
  assertFalse(isStaleClientWorker(
    {
      scope: `${ORIGIN}/blog/`,
      scriptUrl: `${ORIGIN}/blog/sw.js`,
      answeredAsClient: false,
      scriptStatus: 404,
    },
    ORIGIN,
    APP,
  ));
  assertFalse(isStaleClientWorker(
    {
      scope: `${ORIGIN}/`,
      scriptUrl: `${ORIGIN}/sw.js`,
      answeredAsClient: false,
    },
    ORIGIN,
    APP,
  ));
});

Deno.test("the client's old root worker is unregistered once /sw.js is gone", () => {
  assert(isStaleClientWorker(
    {
      scope: `${ORIGIN}/`,
      scriptUrl: `${ORIGIN}/sw.js`,
      answeredAsClient: false,
      scriptStatus: 404,
    },
    ORIGIN,
    APP,
  ));
});
