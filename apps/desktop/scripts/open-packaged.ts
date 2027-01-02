/*
 * Opens a packaged Cal.app on the fixture data and waits for its calendar, so a build that
 * can't start is never published. Usage: `bun scripts/open-packaged.ts <path to Cal.app>`.
 */
import { join, resolve } from "node:path";
import { _electron as electron } from "playwright";

const path = process.argv[2];
if (!path) throw new Error("Usage: bun scripts/open-packaged.ts <path to Cal.app>");

const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
const app = await electron.launch({
  executablePath: join(resolve(path), "Contents/MacOS/Cal"),
  env: { ...env, CAL_FIXTURE: "1" },
});
try {
  const packaged = await app.evaluate(({ app }) => app.isPackaged);
  if (!packaged) throw new Error(`${path} isn't a packaged app`);
  const page = await app.firstWindow();
  await page.waitForSelector("[data-ready]", { timeout: 60_000 });
  console.log(`${path} opened`);
} finally {
  await app.close();
}
