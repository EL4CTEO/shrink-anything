// node npm/check-versions.mjs [tag-or-version]
// Every version string must agree (and match the tag when one is given, in which case CHANGELOG.md must have "## <version>").
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const npm = JSON.parse(read("npm/shrink-anything/package.json"));
const found = {
  "Cargo.toml": /^version = "([^"]+)"/m.exec(read("Cargo.toml"))?.[1],
  "Cargo.lock": /name = "shrink-anything"\r?\nversion = "([^"]+)"/.exec(read("Cargo.lock"))?.[1],
  "npm/shrink-anything/package.json": npm.version,
  ".claude-plugin/plugin.json": JSON.parse(read(".claude-plugin/plugin.json")).version,
  ".codex-plugin/plugin.json": JSON.parse(read(".codex-plugin/plugin.json")).version,
  ...Object.fromEntries(Object.entries(npm.optionalDependencies).map(([k, v]) => [`optionalDependencies ${k}`, v])),
};
const tag = process.argv[2]?.replace(/^v/, "");
const want = tag ?? found["Cargo.toml"];
const bad = Object.entries(found).filter(([, v]) => v !== want).map(([f, v]) => `${f}: ${v} (want ${want})`);
if (tag && !read("CHANGELOG.md").split(/\r?\n/).includes(`## ${tag}`)) bad.push(`CHANGELOG.md: no "## ${tag}" heading`);
if (bad.length) {
  console.error("version mismatch:\n  " + bad.join("\n  "));
  process.exit(1);
}
console.log(`all versions are ${want}`);
