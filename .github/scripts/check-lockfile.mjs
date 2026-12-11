// Lockfile checks, run in CI right after `npm ci`.
//
// 1. Every package is the registry tarball for exactly its name and version,
//    with a sha512 integrity hash, installed under its own name or a reviewed
//    alias. An edit to package-lock.json therefore cannot point an install at
//    another host, or swap in a different package that is also on the registry.
// 2. Every package that declares an install script has been reviewed and is
//    in REVIEWED_INSTALL_SCRIPTS. CI installs with --ignore-scripts, so these
//    scripts never run there, but a package that suddenly gains one is a common
//    sign of a poisoned release. A new one fails this check until someone
//    reviews it.
// 3. Each package matches its own package.json: name, version, dependencies,
//    commands (bin) and install scripts, and every package is required by the
//    project or by another package, and none that production needs is marked
//    dev. npm takes all of these from the lockfile as written, so an edit could
//    otherwise take over a command such as `tsc`, pin a release outside a
//    package's own version range, or slip in an extra package. Packages npm
//    skips on this platform are compared with the registry.
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";

const REVIEWED_INSTALL_SCRIPTS = new Map([
  ["fsevents", "macOS file watching. Never installed on Linux."],
]);

// npm: aliases, as folder name => the package installed there.
const REVIEWED_ALIASES = new Map([]);

const REGISTRY = "https://registry.npmjs.org/";
const SEGMENT = "(?:@[a-z0-9~-][a-z0-9._~-]*/)?[a-z0-9~-][a-z0-9._~-]*";
const PACKAGE_PATH = new RegExp(`^(?:node_modules/${SEGMENT}/)*node_modules/(${SEGMENT})$`, "i");
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;
// npm reads a lockfile entry as the package's manifest, so a field such as
// scripts would run as an install script. Only the fields npm writes for a
// registry package are allowed.
const LOCKFILE_FIELDS = new Set([
  "acceptDependencies", "bin", "bundleDependencies", "cpu", "dependencies", "deprecated", "dev", "devOptional",
  "engines", "funding", "hasInstallScript", "integrity", "libc", "license", "name", "optional",
  "optionalDependencies", "os", "peer", "peerDependencies", "peerDependenciesMeta", "resolved", "version", "workspaces",
]);

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function fail(message) {
  console.error(message);
  process.exit(1);
}

// npm installs from npm-shrinkwrap.json instead when there is one.
if (existsSync("npm-shrinkwrap.json")) fail("npm-shrinkwrap.json is not checked; remove it");
const lock = readJson("package-lock.json");
// A v1 lockfile has no packages map, so the checks below would see nothing.
if (!(lock.lockfileVersion >= 2) || Object.keys(lock.packages ?? {}).length < 2) {
  fail("package-lock.json must be lockfileVersion 2 or later, with a packages map");
}
const entries = Object.entries(lock.packages).filter(([path]) => path !== "");
const problems = [];

// 1 and 2: the lockfile itself.
const declaring = new Set();
for (const [path, meta] of entries) {
  // No repo here uses workspace links or bundled dependencies. npm works both
  // out from the tree, not from these flags, so an entry that claims either is
  // not skipped: it fails until someone reviews it and extends this check.
  if (meta.link || meta.inBundle) {
    problems.push(`${path} is marked ${meta.link ? "link" : "inBundle"}`);
    continue;
  }
  const unexpected = Object.keys(meta).filter((field) => !LOCKFILE_FIELDS.has(field));
  if (unexpected.length > 0) {
    problems.push(`${path} has lockfile fields npm would act on: ${unexpected.join(", ")}`);
    continue;
  }

  const folder = PACKAGE_PATH.exec(path)?.[1];
  if (!folder) {
    problems.push(`${path} is not a node_modules path`);
    continue;
  }
  const name = meta.name ?? folder;
  const expectedName = REVIEWED_ALIASES.get(folder) ?? folder;
  if (name !== expectedName) {
    problems.push(`${path} installs ${name}, expected ${expectedName} (see REVIEWED_ALIASES)`);
    continue;
  }
  if (!VERSION.test(meta.version ?? "")) {
    problems.push(`${path} has an invalid version: ${meta.version}`);
    continue;
  }

  const expected = `${REGISTRY}${name}/-/${name.split("/").pop()}-${meta.version}.tgz`;
  if (meta.resolved !== expected) {
    problems.push(`${path} resolves to ${meta.resolved ?? "nothing"}, expected ${expected}`);
  }
  if (!SHA512.test(meta.integrity ?? "")) problems.push(`${path} has no sha512 integrity hash`);
  if (meta.hasInstallScript) declaring.add(name);
}

for (const name of [...declaring].sort()) {
  if (!REVIEWED_INSTALL_SCRIPTS.has(name)) {
    problems.push(`${name} declares an install script and is not in REVIEWED_INSTALL_SCRIPTS`);
  }
}
for (const name of REVIEWED_INSTALL_SCRIPTS.keys()) {
  if (!declaring.has(name)) console.log(`note: ${name} no longer declares an install script; remove it from the list`);
}
if (problems.length > 0) fail(problems.join("\n"));

// 3: each package as npm installed it. npm skips optional packages built for
// other platforms; those are compared with what the registry publishes, since
// they install elsewhere, such as in the Alpine Docker build.
const packages = new Map();
const skipped = [];
for (const [path, meta] of entries) {
  if (existsSync(`${path}/package.json`)) packages.set(path, readJson(`${path}/package.json`));
  else if (meta.optional || meta.devOptional) skipped.push([path, meta]);
  else problems.push(`${path} is not installed; run this after npm ci`);
}
await Promise.all(
  skipped.map(async ([path, meta]) => {
    const name = meta.name ?? PACKAGE_PATH.exec(path)[1];
    const response = await fetch(`${REGISTRY}${name}/${meta.version}`);
    if (!response.ok) {
      problems.push(`${path}: the registry answered ${response.status} for ${name}@${meta.version}`);
      return;
    }
    const manifest = await response.json();
    packages.set(path, manifest);
    if (manifest.dist?.integrity !== meta.integrity) problems.push(`${path} integrity differs from the registry's`);
  }),
);

// JSON with object keys sorted, so that key order never matters.
const canonical = (value) =>
  JSON.stringify(value ?? {}, (key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );

function commandsOf(pkg) {
  const bin = typeof pkg.bin === "string" ? { [pkg.name.split("/").pop()]: pkg.bin } : pkg.bin ?? {};
  // npm keeps only the base name of a command and a normalized relative target.
  return canonical(
    Object.fromEntries(
      Object.entries(bin).map(([command, target]) => [
        posix.basename(command.replace(/\\/g, "/")),
        posix.join("/", String(target).replace(/\\/g, "/")).slice(1),
      ]),
    ),
  );
}

// The fields npm builds the tree from. npm drops a dependency that is also
// listed as optional.
function edgesOf(source) {
  const optional = source.optionalDependencies ?? {};
  const dependencies = Object.entries(source.dependencies ?? {}).filter(([name]) => !(name in optional));
  return canonical({
    acceptDependencies: source.acceptDependencies ?? {},
    bundleDependencies: source.bundleDependencies ?? [],
    dependencies: Object.fromEntries(dependencies),
    optionalDependencies: optional,
    peerDependencies: source.peerDependencies ?? {},
    peerDependenciesMeta: source.peerDependenciesMeta ?? {},
  });
}

for (const [path, meta] of entries) {
  const pkg = packages.get(path);
  if (!pkg) continue;
  if (pkg.name !== (meta.name ?? PACKAGE_PATH.exec(path)[1]) || pkg.version !== meta.version) {
    problems.push(`${path} is ${pkg.name}@${pkg.version}, not what the lockfile says`);
  }
  if (edgesOf(meta) !== edgesOf(pkg)) problems.push(`${path} lockfile dependencies differ from the package's`);
  // npm skips an optional package these rule out, so an entry that drops one
  // would install it where it does not belong. Older npm releases never record
  // libc (npm then installs every libc build), so only a recorded libc counts.
  for (const field of ["os", "cpu", "libc", "engines"]) {
    const recorded = field !== "libc" || meta.libc;
    if (recorded && canonical(meta[field]) !== canonical(pkg[field])) {
      problems.push(`${path} lockfile ${field} differs from the package's`);
    }
  }
  if (commandsOf(pkg) !== canonical(meta.bin)) {
    problems.push(`${path} lockfile commands ${canonical(meta.bin)} differ from the package's ${commandsOf(pkg)}`);
  }
  // The registry lists a binding.gyp build as scripts.install.
  const scripts = pkg.scripts ?? {};
  const hasInstallScript = Boolean(
    scripts.preinstall || scripts.install || scripts.postinstall || existsSync(`${path}/binding.gyp`),
  );
  if (hasInstallScript !== Boolean(meta.hasInstallScript)) {
    problems.push(`${path} hasInstallScript is ${Boolean(meta.hasInstallScript)} in the lockfile, ${hasInstallScript} in the package`);
  }
}

// Node's lookup: the nearest node_modules/<name> walking up from `from`.
function resolve(from, name) {
  for (let base = from; ; ) {
    const candidate = base ? `${base}/node_modules/${name}` : `node_modules/${name}`;
    if (lock.packages[candidate]) return candidate;
    if (!base) return null;
    const parent = base.lastIndexOf("/node_modules/");
    base = parent === -1 ? "" : base.slice(0, parent);
  }
}

// A peer makes a package required only where npm installs and checks peers:
// never with legacy-peer-deps, and never for an optional peer.
const legacyPeerDeps = existsSync(".npmrc") && /^\s*legacy-peer-deps\s*=\s*true\s*$/m.test(readFileSync(".npmrc", "utf8"));
function requiredPeers(pkg) {
  if (legacyPeerDeps) return {};
  const peers = Object.entries(pkg.peerDependencies ?? {});
  return Object.fromEntries(peers.filter(([name]) => !pkg.peerDependenciesMeta?.[name]?.optional));
}

// The packages required by package.json, through the packages' own dependency
// lists, not the lockfile's.
function requiredFrom(withDevDependencies) {
  const required = new Set();
  const queue = [["", readJson("package.json"), true]];
  while (queue.length > 0) {
    const [from, pkg, isRoot] = queue.pop();
    const names = Object.keys({
      ...pkg.dependencies,
      ...pkg.optionalDependencies,
      ...requiredPeers(pkg),
      ...(isRoot && withDevDependencies ? pkg.devDependencies : {}),
    });
    for (const name of names) {
      const at = resolve(from, name);
      if (!at || required.has(at) || !packages.has(at)) continue;
      required.add(at);
      queue.push([at, packages.get(at), false]);
    }
  }
  return required;
}
const required = requiredFrom(true);
for (const [path] of entries) {
  if (packages.has(path) && !required.has(path)) problems.push(`${path} is not required by any package`);
}
// npm ci --omit=dev, as in the Docker images, leaves out what the lockfile
// marks dev without checking it.
for (const path of requiredFrom(false)) {
  if (lock.packages[path].dev) problems.push(`${path} is needed in production but the lockfile marks it dev`);
}

if (problems.length > 0) fail(problems.join("\n"));
console.log(`package-lock.json ok: every package is its registry tarball and matches its own package.json; ${declaring.size} reviewed install scripts (not run)`);
