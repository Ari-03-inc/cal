/*
 * electron-builder's own signing step, except that two helpers get entitlements of their own:
 * calaudio the microphone, and transcribe-cli none. electron-builder signs everything inside
 * the app with `entitlementsInherit`, which gives V8's memory exceptions and not the
 * microphone.
 */
import { createRequire } from "node:module";
import { join } from "node:path";

const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
const { sign: signApp } = builder("app-builder-lib/out/codeSign/macCodeSign");

const resources = join("Contents", "Resources");
const build = join(import.meta.dirname, "../build");
const own = {
  [join(resources, "calaudio")]: join(build, "entitlements.audio.plist"),
  [join(resources, "transcribe-cli")]: join(build, "entitlements.none.plist"),
};

/** @type {import("app-builder-lib").CustomMacSign} */
export async function sign(options) {
  await signApp({
    ...options,
    optionsForFile: (file) => {
      const entitlements = Object.entries(own).find(([helper]) => file.endsWith(helper))?.[1];
      return { ...options.optionsForFile?.(file), ...(entitlements && { entitlements }) };
    },
  });
}
