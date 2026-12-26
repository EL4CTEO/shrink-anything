# Reviewing dependencies and assets

~~~sh
shrink-anything scan --only dep,asset,duplicate
~~~

The scan reads project files without installing packages or running project code. Protected files can supply evidence of use. An eligible finding has a proposed edit that can enter verification. Review findings stay untouched.

| Kind | Evidence | What can enter verification by default |
| --- | --- | --- |
| `dep` | A declaration has no observed consumer. | Selected npm runtime declarations in private, single-package projects. |
| `asset` | An image, font, audio or video filename has no observed reference. | Deleting a local media file when the scan has readable consumers and no detected ambiguity. |
| `duplicate` | Two files have the same size and SHA-256 digest. | Deleting an extra media copy that independently meets the asset checks. One original stays. |

Include `duplicate` to see redundant media copies. This kind also includes a separate review of matching function bodies. The file comparison covers nonempty media and other files of at least 256 bytes, with common metadata excluded.

## Dependencies

Workspace source can establish use of a dependency declared in a parent package. Scripts, configuration, executable aliases and peer metadata also count. A lockfile entry alone does not establish use. A package can supply a command under a different name or a plugin loaded by convention.

By default, automatic npm edits require readable source, a complete scan and no detected lockfile, workspace, package scripts or computed module loading. Development dependencies stay under review. Multiple removals may form one edit to keep JSON valid. Default byte estimates cover declaration text only.

Use [`--deps`](deps.md) for private npm applications with scripts or workspaces and a v2 or v3 lockfile. It updates declarations and lock entries together, traces transitive dependencies and reports local installed bytes separately. `--full` includes this pass.

Python, Cargo, Go and Composer checks are review-only. Distribution names can differ from imports, and macros or service configuration can load code indirectly. Composer checks require a locked library with a plain PSR-4 mapping. Generated Python dependency lists are skipped when recognized.

## Assets

Filename matches include encoded URLs, Markdown and CSS references. A shared basename can protect several paths. The scanner also recognizes some extensionless names, Android resource IDs and high-density image variants.

Public directories, detected dynamic paths and incomplete scans prevent automatic removal. Some conventional files and directories published through npm are skipped entirely. External clients may still request a URL that never appears in the repository. Check deployed routes and generated bundles before removing media, and verify dependency changes in a clean installation.
