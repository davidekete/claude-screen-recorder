// Defaults shared by the server and setup.

import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Where recordings go when RECORDINGS_DIR isn't set. Earlier versions (claude-screen-recorder) used
 *  ~/Movies/claude-recordings: if that folder exists, keep using it so nothing moves. */
export function defaultRecordingsDir(): string {
  const legacy = path.join(os.homedir(), "Movies", "claude-recordings");
  return existsSync(legacy) ? legacy : path.join(os.homedir(), "Movies", "screen-recordings");
}
