// Publishes the npm packages from release binaries:
//   node npm/publish.mjs <version> <dir with bin-<rust target>/shrink-anything[.exe]> [--dry-run] [--stage]
// --stage uses `npm stage publish`: the packages wait on npm until you approve them (npm stage list, then
// npm stage approve <id> for each, which asks for 2FA), so a release can be built without a person present.
// One package per platform (@el4cteo/shrink-anything-<os>-<cpu>) plus the @el4cteo/shrink-anything launcher.
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [version, dist, ...flags] = process.argv.slice(2);
if (!version || !dist) throw new Error("usage: node npm/publish.mjs <version> <dist> [--dry-run] [--stage]");
const dry = flags.includes("--dry-run");
const stage = flags.includes("--stage");
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const out = path.join(root, "target", "npm");
rmSync(out, { recursive: true, force: true });

const TARGETS = {
  "x86_64-pc-windows-msvc": ["win32", "x64"],
  "x86_64-unknown-linux-gnu": ["linux", "x64"],
  "aarch64-unknown-linux-gnu": ["linux", "arm64"],
  "aarch64-apple-darwin": ["darwin", "arm64"],
  "x86_64-apple-darwin": ["darwin", "x64"],
};
const main = JSON.parse(readFileSync(path.join(here, "shrink-anything", "package.json"), "utf8"));
const shell = process.platform === "win32";
// A re-run after a partial failure must not die on the packages that already went out.
const isPublished = (name) => {
  try {
    return execFileSync("npm", ["view", `${name}@${version}`, "version"], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", shell }).trim() === version;
  } catch {
    return false;
  }
};
// npm view never shows a staged version: ask the staging area too
const isStaged = (name) => {
  try {
    return execFileSync("npm", ["stage", "list", name], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", shell }).includes(version);
  } catch {
    return false;
  }
};
const publish = (dir, name) => {
  if (!dry && isPublished(name)) return console.log(`${name}@${version} is already on npm, skipping`);
  if (!dry && stage && isStaged(name)) return console.log(`${name}@${version} is already staged, skipping`);
  const provenance = process.env.GITHUB_ACTIONS ? ["--provenance"] : [];
  const args = [...(stage ? ["stage", "publish"] : ["publish"]), "--access", "public", ...(dry ? ["--dry-run"] : provenance)];
  execFileSync("npm", args, { cwd: dir, stdio: "inherit", shell });
};

const platformPackages = Object.values(TARGETS).map(([os, cpu]) => `@el4cteo/shrink-anything-${os}-${cpu}`);
if (Object.keys(main.optionalDependencies).sort().join() !== platformPackages.sort().join()) {
  throw new Error("optionalDependencies in npm/shrink-anything/package.json don't match TARGETS");
}

for (const [target, [os, cpu]] of Object.entries(TARGETS)) {
  const exe = os === "win32" ? "shrink-anything.exe" : "shrink-anything";
  const src = path.join(dist, `bin-${target}`, exe);
  if (!existsSync(src)) throw new Error(`missing ${src}`);
  const name = `@el4cteo/shrink-anything-${os}-${cpu}`;
  const dir = path.join(out, `shrink-anything-${os}-${cpu}`);
  mkdirSync(path.join(dir, "bin"), { recursive: true });
  copyFileSync(src, path.join(dir, "bin", exe));
  copyFileSync(path.join(root, "LICENSE"), path.join(dir, "LICENSE"));
  chmodSync(path.join(dir, "bin", exe), 0o755);
  const pkg = {
    name,
    version,
    description: `The ${os}-${cpu} binary for shrink-anything.`,
    repository: main.repository,
    license: "MIT",
    os: [os],
    cpu: [cpu],
    ...(os === "linux" ? { libc: ["glibc"] } : {}),
    files: ["bin", "LICENSE"],
  };
  writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  publish(dir, name);
}

const dir = path.join(out, "shrink-anything");
mkdirSync(path.join(dir, "bin"), { recursive: true });
copyFileSync(path.join(here, "shrink-anything", "bin", "shrink-anything.js"), path.join(dir, "bin", "shrink-anything.js"));
copyFileSync(path.join(root, "README.md"), path.join(dir, "README.md"));
copyFileSync(path.join(root, "LICENSE"), path.join(dir, "LICENSE"));
main.version = version;
for (const dep of Object.keys(main.optionalDependencies)) main.optionalDependencies[dep] = version;
writeFileSync(path.join(dir, "package.json"), JSON.stringify(main, null, 2) + "\n");
publish(dir, main.name);
