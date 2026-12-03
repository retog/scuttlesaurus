/**
 * Side effect only (test-only): installs the `linkedom` DOM globally, so that
 * modules defining elements can be imported statically after this one.
 *
 * @module
 */
import { installDom } from "./dom.ts";

installDom();
