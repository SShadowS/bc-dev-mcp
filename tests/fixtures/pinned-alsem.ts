import { ALSEM_DOWNLOAD_ENV_VAR, alsemVersionOf, createAlSemResolver } from "../../src/core/alsem-binary";
import { ALSEM_PIN } from "../../src/core/alsem-pin";

/*
 * The real al-sem the live tests run: the one the server would (BC_DEV_ALSEM, a PATH copy that
 * satisfies the pin, the verified cache, the pinned download). Recorded fixtures cannot show that a
 * moved pin broke a reader; these runs do. CI always downloads the pin, and fails without it.
 * Locally nothing is downloaded: the live tests are skipped until the pin is cached (any server run
 * does that), or set BC_DEV_ALSEM_TEST_DOWNLOAD=1.
 */
const download = Boolean(process.env["CI"]) || process.env["BC_DEV_ALSEM_TEST_DOWNLOAD"] === "1";
const resolution = await createAlSemResolver({
  env: download ? process.env : { ...process.env, [ALSEM_DOWNLOAD_ENV_VAR]: "0" },
  platform: process.platform,
  arch: process.arch,
  fetchFn: fetch,
  versionOf: alsemVersionOf,
  log: () => {},
  now: Date.now,
}).resolve();

if (resolution.source === "unavailable") {
  const why = `al-sem ${ALSEM_PIN.version} is not available: ${resolution.reason}`;
  if (download) throw new Error(why);
  console.warn(`live al-sem tests skipped: ${why}`);
}

/** Path of the al-sem to run live, or undefined (skip). */
export const pinnedAlsem: string | undefined = resolution.source === "unavailable" ? undefined : resolution.path;
