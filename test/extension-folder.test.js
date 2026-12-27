import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXTENSION_DIR, ROOT, VERSION } from "../src/config.js";
import { placeExtension } from "../src/extension-folder.js";

function emptyHome(t) {
  const home = mkdtempSync(join(tmpdir(), "twinjar-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, folder: join(home, "twinjar-extension") };
}
const manifestIn = (folder) =>
  JSON.parse(readFileSync(join(folder, "manifest.json"), "utf8"));

test("the extension and the package have the same version", () => {
  assert.equal(manifestIn(EXTENSION_DIR).version, VERSION);
});

test("the extension is put in the home folder and updated there", (t) => {
  const { home, folder } = emptyHome(t);
  assert.deepEqual(placeExtension(home), { folder, previous: "" });
  assert.ok(existsSync(join(folder, "popup", "popup.html")));

  const old = { ...manifestIn(folder), version: "0.0.1" };
  writeFileSync(join(folder, "manifest.json"), JSON.stringify(old));
  assert.equal(placeExtension(home).previous, "0.0.1");
  assert.equal(manifestIn(folder).version, VERSION);
});

test("a folder that is something else is left alone", (t) => {
  const { home, folder } = emptyHome(t);
  mkdirSync(folder);
  writeFileSync(join(folder, "notes.txt"), "mine");
  assert.throws(() => placeExtension(home), /something else/);
  assert.ok(!existsSync(join(folder, "manifest.json")));

  // A link could lead to somebody's own copy of the source.
  rmSync(folder, { recursive: true });
  symlinkSync(EXTENSION_DIR, folder);
  assert.throws(() => placeExtension(home), /something else/);
});

test("the command says where the extension is", (t) => {
  const { home, folder } = emptyHome(t);
  const run = () =>
    execFileSync(
      process.execPath,
      [join(ROOT, "bin", "twinjar.js"), "extension"],
      { env: { ...process.env, HOME: home, USERPROFILE: home } },
    ).toString();
  assert.ok(run().includes(folder));
  assert.match(run(), /reload arrow/);
});
