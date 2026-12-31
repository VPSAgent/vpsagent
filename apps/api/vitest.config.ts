import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "vitest/config";

const RAM_DISK = "/dev/shm";
const MIN_FREE_BYTES = 256 * 1024 * 1024;

/**
 * Every test server has its own real database, which waits for the disk on each write. In memory
 * the same writes take no time. Falls back to the normal temporary folder.
 */
function createTempRoot(): string {
  try {
    const { bavail, bsize } = fs.statfsSync(RAM_DISK);
    if (bavail * bsize >= MIN_FREE_BYTES) {
      return fs.mkdtempSync(path.join(RAM_DISK, "vpsagent-test-"));
    }
  } catch {
    // no usable RAM disk here
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-test-"));
}

const tempRoot = createTempRoot();
// On the normal disk, because a RAM disk may not allow running programs from it.
const programsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "vpsagent-test-bin-"));
process.on("exit", () => {
  for (const dir of [tempRoot, programsRoot]) fs.rmSync(dir, { recursive: true, force: true });
});

export default defineConfig({
  test: {
    pool: "threads",
    env: { TMPDIR: tempRoot, VPSAGENT_TEST_PROGRAMS: programsRoot },
    // Many tests run several full servers. The default of 5 s is too tight on a busy machine.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
