import fs from "node:fs";
import path from "node:path";

/**
 * Makes a stand-in for a program such as `docker` runnable. Test folders can be on a RAM disk that
 * does not allow programs; there the file moves to the normal disk and a link takes its place.
 */
export function makeRunnable(file: string): void {
  fs.chmodSync(file, 0o755);
  try {
    fs.accessSync(file, fs.constants.X_OK);
  } catch {
    const dir = fs.mkdtempSync(path.join(process.env.VPSAGENT_TEST_PROGRAMS!, "bin-"));
    const real = path.join(dir, path.basename(file));
    fs.copyFileSync(file, real);
    fs.chmodSync(real, 0o755);
    fs.rmSync(file);
    fs.symlinkSync(real, file);
  }
}
