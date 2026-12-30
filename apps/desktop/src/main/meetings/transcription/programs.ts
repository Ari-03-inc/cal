import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";

// For running programs on this Mac.

// Only what a program needs to run: Cal's own environment stays Cal's.
export const programEnv = (cwd: string) => ({
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin",
  HOME: homedir(),
  TMPDIR: cwd,
  LANG: "en_US.UTF-8",
});

export const isProgram = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
};
