# Grouping Go declarations

Use `--deep --only simplify` to look for short runs of adjacent Go declarations that repeat a type. `--full` includes the same pass. Scanning parses source without running the Go toolchain or loading package dependencies.

~~~sh
shrink-anything scan --deep --only simplify
shrink-anything plan --deep --only simplify
shrink-anything verify --deep --only simplify -- go test -count=1 -v ./...
~~~

Review the plan first. Use a trusted check that covers the packages and build configurations you ship. The example runs the default build tags for the current platform with Go's test result cache disabled. Use `--id` to select findings or `--exclude` to protect code that depends on a particular declaration layout. See [safety and recovery](safety.md) for applying and undoing changes.

## What changes

The `simplify.go-parameters` rule shares a type across adjacent named parameters or named results on one line. Each proposal covers at most four names. Variadic parameters and unnamed arguments stay separate.

~~~diff
-type EqualFunc func(ix int, iy int) Result
+type EqualFunc func(ix, iy int) Result
~~~

The `simplify.go-fields` rule groups up to three consecutive fields of the same visibility and type. Each proposal covers the complete field list so it can realign columns, preserve indentation and line endings, and skip changes that would erase the byte saving.

~~~diff
 type defaultReporter struct {
-    root *valueNode
-    curr *valueNode
+    root, curr *valueNode
 }
~~~

Both examples come from [go-cmp](https://github.com/google/go-cmp/tree/d48f6b5daa4acf1fa41cd641c703d4986c5870f8). Field and parameter names, order and types stay the same. The source layout changes. A code generator or other consumer of Go syntax trees may distinguish grouped names from individual declarations.

## Limits

- The parser must recognize the complete file. Protected files, tests, cgo imports, retention markers, line directives and Go tool directives such as `//go:generate` block edits. Build constraints stay in place.
- Type spelling must match exactly. Eligible types use simple ASCII names, optionally qualified, with limited support for pointers and slices. The analyzer never infers that two aliases denote the same type.
- Comments inside the list block grouping. Structs also require untagged, named fields on consistently indented consecutive lines. Embedded fields, blank lines, blank identifiers and long runs block the struct edit.
- The pass makes no reachability decisions. A declaration used only by tests, by a platform-specific file or behind a build tag stays available.

## Pinned checks

These results use `--deep --only simplify` and count only the two Go rules. The two byte columns measure source with the observed checkout line endings and with LF line endings. There is no binary size claim.

| Project and revision | Parameter groups | Structs | Files changed | Checkout bytes saved | LF bytes saved |
| --- | ---: | ---: | ---: | ---: | ---: |
| [GitHub CLI · 0c8853f](https://github.com/cli/cli/tree/0c8853fe5d5b5ec65e967daaf026b1f8ea130771) | 102 | 95 | 99 | 2,359 | 2,229 |
| [Gin · 27797b1](https://github.com/gin-gonic/gin/tree/27797b1555615c36e807deaa7fe0b8623475c425) | 0 | 3 | 3 | 37 | 37 |
| [go-cmp · d48f6b5](https://github.com/google/go-cmp/tree/d48f6b5daa4acf1fa41cd641c703d4986c5870f8) | 1 | 1 | 2 | 15 | 15 |
| [Google UUID · 2d3c2a9](https://github.com/google/uuid/tree/2d3c2a9cc518326daf99a383f07c4d3c44317e4d) | 0 | 0 | 0 | 0 | 0 |

**Go-cmp test run.** With Go 1.27.4 on Windows amd64 and no network dependencies, the CLI accepted both edits in one trial. The baseline and edited copies each recorded 733 Go pass lines including subtests. The [machine-readable record](evidence/go.json) includes file hashes, scope and skipped counts. The following commands reproduce the checks in a disposable copy of that revision.

~~~sh
go test -count=1 -tags=cmp_debug -run '^TestResult$' -v ./cmp/internal/diff
shrink-anything verify --deep --only simplify --timeout 360 -- go test -count=1 -timeout 120s -v ./...
shrink-anything cut --deep --only simplify --timeout 360 -- go test -count=1 -timeout 120s -v ./...
go test -count=1 -tags=cmp_debug -run '^TestResult$' -v ./cmp/internal/diff
shrink-anything scan --deep --only simplify
shrink-anything undo
~~~

The tagged test passed before and after the cut. The rescan found zero further simplifications. After undo, the digest of the original project files matched the starting digest.

**Static checks across projects.** Go's parser accepted all 104 edited files before and after grouping. Expanding grouped names to individual declarations and comparing Go scanner tokens, including comments, found no differences. All 104 files stayed clean under `gofmt` after line-ending normalization. For 107 changed struct or parameter lists expressible with built-in types alone, isolated `go/types` and `go tool compile` checks also passed. Nine unprotected GitHub CLI files had incomplete syntax trees and received no edits. The trial did not run the Gin, GitHub CLI or UUID test suites.
