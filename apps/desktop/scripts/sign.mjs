/*
 * electron-builder's own signing step, except that the calaudio helper gets
 * build/entitlements.audio.plist. electron-builder signs everything inside the app with
 * `entitlementsInherit`, which gives V8's memory exceptions and not the microphone.
 */
import { createRequire } from "node:module";
import { join } from "node:path";

const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder"));
const { sign: signApp } = builder("app-builder-lib/out/codeSign/macCodeSign");

const audioHelper = join("Contents", "Resources", "calaudio");
const audioEntitlements = join(import.meta.dirname, "../build/entitlements.audio.plist");

/** @type {import("app-builder-lib").CustomMacSign} */
export async function sign(options) {
  await signApp({
    ...options,
    optionsForFile: (file) => ({
      ...options.optionsForFile?.(file),
      ...(file.endsWith(audioHelper) && { entitlements: audioEntitlements }),
    }),
  });
}
