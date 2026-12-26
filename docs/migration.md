# Upgrading Shrink Anything

## From 1.0 to 1.5

Keep the existing `.shrink/v1` history. The regular scan still works. Run `scan --full` once to compare new proposals and review coverage warnings before changing a CI job. Create new plans, baselines and reports for the new version and scope. The optional `bundle` command runs your supplied build. `pack` invokes npm offline with scripts disabled. [Choose a workflow](cli.md).

## From the 0.x CLI

Version 1 is a fresh implementation. Keep the old executable available separately if you need to restore a 0.x change first. The new journal lives in `.shrink/v1` and cannot restore a previous version's backups. Never delete an old journal just to upgrade.

| Previous workflow | v1 |
| --- | --- |
| Install a Rust binary | Use the Node 26 build or an npm tarball. Check `shrink-anything --version` and `doctor`. |
| `scan` | Use the same command or open the keyboard console. Add `--only duplicate,simplify` to review repeated logic. |
| Persist exclusions through a previous command | Save protection patterns in `.shrinkignore` or repeat `--exclude`. Git-ignored files do not supply references. |
| `go --agent …` | Use `task` to create a compact brief, or configure the [skill and MCP server](agents.md). Shrink never starts an external agent for you. |
| `go` or `cut` | Both verify in copies and deliver the passing subset. Start with `plan` and `verify` for a preview. Use `--id` and `--expect` to repeat a selection. |
| `verify` against an old run | Each verification measures a fresh baseline. Use a CI baseline for changes in static findings. |
| `--fix` or multi-round cuts | Run your formatter separately and inspect its diff. Rescan after changes. Checks must leave tracked inputs intact. |
| `--size` | Compare two existing builds with `weigh dist --against old-dist --gzip`. |
| `undo --all` or `undo --force` | Inspect `status` and restore one reviewed session at a time. Conflicts stop restoration. |
| PR output | Generate each artifact explicitly with `report --format markdown`, `svg`, `html`, `sarif` or `json`. |

A passing check establishes what your command covered. Revisit dynamic imports, API contracts and deployment paths when deciding what to remove. Read [safety and recovery](safety.md) before the first write.
