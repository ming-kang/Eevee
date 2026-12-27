import { isAbsolute } from "node:path";
import { installRelease } from "../apps/cli/src/installation.ts";
import { type Feed, fetchRelease } from "../packages/engine/src/release.ts";

declare const __EEVEE_FEED__: Feed;

const [root, version, runtimeArchive] = process.argv.slice(2);
if (!root || !isAbsolute(root) || !version || !runtimeArchive)
  throw new Error("Invalid installer arguments");
const feed = __EEVEE_FEED__;
const release = await fetchRelease(feed, version);
await installRelease({ root, feed }, release, { runtimeArchive });
