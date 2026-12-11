// Tampering cases for check-lockfile.mjs. Each test builds a small installed
// project in a temporary folder, edits it the way a malicious lockfile change
// could, and expects the check to fail. Packages npm skips on this platform are
// checked against the live registry and are not covered here.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CHECK = join(dirname(fileURLToPath(import.meta.url)), "check-lockfile.mjs");

const entry = (name, version, fields = {}) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split("/").pop()}-${version}.tgz`,
  integrity: `sha512-${"A".repeat(86)}==`,
  ...fields,
});

// app depends on left, left on right, and app (for development only) on tool,
// which has a command. All three are installed.
function project() {
  return {
    npmrc: "",
    files: {},
    packageJson: { name: "app", version: "1.0.0", dependencies: { left: "^1.0.0" }, devDependencies: { tool: "^3.0.0" } },
    lock: {
      name: "app",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "app", version: "1.0.0", dependencies: { left: "^1.0.0" }, devDependencies: { tool: "^3.0.0" } },
        "node_modules/left": entry("left", "1.0.0", { dependencies: { right: "^2.0.0" } }),
        "node_modules/right": entry("right", "2.1.0"),
        "node_modules/tool": entry("tool", "3.0.0", { dev: true, bin: { tool: "cli.js" } }),
      },
    },
    installed: {
      "node_modules/left": { name: "left", version: "1.0.0", dependencies: { right: "^2.0.0" } },
      "node_modules/right": { name: "right", version: "2.1.0" },
      "node_modules/tool": { name: "tool", version: "3.0.0", bin: { tool: "cli.js" } },
    },
  };
}

// left also takes shared as a peer, and nothing else requires shared.
function withPeer(p, meta = {}) {
  p.lock.packages["node_modules/left"].peerDependencies = { shared: "^1.0.0" };
  p.installed["node_modules/left"].peerDependencies = { shared: "^1.0.0" };
  if (Object.keys(meta).length > 0) {
    p.lock.packages["node_modules/left"].peerDependenciesMeta = meta;
    p.installed["node_modules/left"].peerDependenciesMeta = meta;
  }
  p.lock.packages["node_modules/shared"] = entry("shared", "1.0.0", { peer: true });
  p.installed["node_modules/shared"] = { name: "shared", version: "1.0.0" };
}

function check(edit = () => {}) {
  const p = project();
  edit(p);
  const dir = mkdtempSync(join(tmpdir(), "check-lockfile-"));
  try {
    const write = (file, content) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), typeof content === "string" ? content : JSON.stringify(content));
    };
    write("package.json", p.packageJson);
    write("package-lock.json", p.lock);
    write(".npmrc", p.npmrc);
    for (const [path, manifest] of Object.entries(p.installed)) write(`${path}/package.json`, manifest);
    for (const [file, content] of Object.entries(p.files)) write(file, content);
    const result = spawnSync(process.execPath, [CHECK], { cwd: dir, encoding: "utf8" });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function rejects(edit, message) {
  const { status, output } = check(edit);
  assert.equal(status, 1, output);
  assert.match(output, message);
}

test("accepts an untampered project", () => {
  const { status, output } = check();
  assert.equal(status, 0, output);
});

test("rejects npm-shrinkwrap.json", () => {
  rejects((p) => (p.files["npm-shrinkwrap.json"] = "{}"), /npm-shrinkwrap\.json/);
});

test("rejects a lockfile without a packages map", () => {
  rejects((p) => (p.lock.lockfileVersion = 1), /lockfileVersion 2/);
});

test("rejects a tarball that is not the package's own", () => {
  rejects((p) => (p.lock.packages["node_modules/right"].resolved = "https://evil.example/right-2.1.0.tgz"), /resolves to https:\/\/evil/);
  rejects(
    (p) => (p.lock.packages["node_modules/right"].resolved = "https://registry.npmjs.org/evil/-/evil-2.1.0.tgz"),
    /right resolves to https:\/\/registry\.npmjs\.org\/evil\//,
  );
});

test("rejects another package installed under a known name", () => {
  rejects((p) => (p.lock.packages["node_modules/right"].name = "evil"), /installs evil, expected right/);
});

test("rejects link and bundled entries", () => {
  rejects((p) => (p.lock.packages["node_modules/right"].link = true), /marked link/);
  rejects((p) => (p.lock.packages["node_modules/right"].inBundle = true), /marked inBundle/);
});

test("rejects lockfile fields npm would act on", () => {
  rejects((p) => (p.lock.packages["node_modules/right"].scripts = { postinstall: "node x.js" }), /fields npm would act on: scripts/);
});

test("rejects an invalid version or integrity", () => {
  rejects((p) => (p.lock.packages["node_modules/right"].version = "2.1.0/../../x"), /invalid version/);
  rejects((p) => (p.lock.packages["node_modules/right"].integrity = "sha1-abc"), /no sha512 integrity/);
});

test("rejects a lockfile entry that is not what npm installed", () => {
  rejects((p) => Object.assign(p.lock.packages["node_modules/right"], entry("right", "2.0.0")), /is right@2\.1\.0, not what the lockfile says/);
  rejects((p) => (p.installed["node_modules/right"].name = "evil"), /right is evil@2\.1\.0, not what the lockfile says/);
});

test("rejects dependencies the package does not declare", () => {
  // npm checks versions against these lockfile ranges, so a faked range lets
  // an older release in.
  rejects((p) => (p.lock.packages["node_modules/left"].dependencies = { right: "2.0.0" }), /left lockfile dependencies differ/);
});

test("rejects a command the package does not declare", () => {
  rejects((p) => (p.lock.packages["node_modules/right"].bin = { tsc: "evil.js" }), /right lockfile commands/);
});

test("rejects a hidden or unreviewed install script", () => {
  rejects((p) => (p.installed["node_modules/right"].scripts = { postinstall: "node x.js" }), /hasInstallScript is false in the lockfile, true/);
  rejects((p) => (p.files["node_modules/right/binding.gyp"] = "{}"), /hasInstallScript is false in the lockfile, true/);
  rejects((p) => {
    p.lock.packages["node_modules/right"].hasInstallScript = true;
    p.installed["node_modules/right"].scripts = { postinstall: "node x.js" };
  }, /right declares an install script and is not in REVIEWED_INSTALL_SCRIPTS/);
});

test("rejects platform fields that differ from the package's", () => {
  rejects((p) => (p.lock.packages["node_modules/right"].engines = { node: ">=99" }), /right lockfile engines differs/);
  rejects((p) => (p.installed["node_modules/right"].os = ["darwin"]), /right lockfile os differs/);
  rejects((p) => (p.installed["node_modules/right"].cpu = ["arm64"]), /right lockfile cpu differs/);
  rejects((p) => (p.lock.packages["node_modules/right"].libc = ["musl"]), /right lockfile libc differs/);
});

test("accepts a libc the lockfile does not record", () => {
  const { status, output } = check((p) => (p.installed["node_modules/right"].libc = ["glibc"]));
  assert.equal(status, 0, output);
});

test("rejects a package that is not installed", () => {
  rejects((p) => delete p.installed["node_modules/right"], /right is not installed/);
});

test("rejects a package nothing requires", () => {
  rejects((p) => {
    p.lock.packages["node_modules/extra"] = entry("extra", "1.0.0");
    p.installed["node_modules/extra"] = { name: "extra", version: "1.0.0" };
  }, /extra is not required by any package/);
});

test("rejects a production package marked dev", () => {
  // npm ci --omit=dev leaves out what the lockfile marks dev.
  rejects((p) => (p.lock.packages["node_modules/right"].dev = true), /right is needed in production but the lockfile marks it dev/);
});

test("counts a required peer only where npm installs peers", () => {
  const { status, output } = check((p) => withPeer(p));
  assert.equal(status, 0, output);
  rejects((p) => {
    withPeer(p);
    p.npmrc = "legacy-peer-deps=true\n";
  }, /shared is not required by any package/);
  rejects((p) => withPeer(p, { shared: { optional: true } }), /shared is not required by any package/);
});
