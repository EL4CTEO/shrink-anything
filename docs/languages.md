# Language coverage

Start with `shrink-anything languages` to see which edits need `--deep`. Add `--json` for the file extensions and scanner behind each language.

```sh
shrink-anything languages
shrink-anything scan --deep --only code
shrink-anything plan --deep --only code
```

**Standard** edits are available in a normal scan. **Deep** adds language-specific checks and examines protected source files for syntax errors that could hide references. A standard scan can still flag some deep candidates for manual review.

If you started with `--deep`, repeat it along with the same `--only` and `--exclude` options when you explain an ID, load a plan, compare a baseline, verify or apply changes.

A **ready** finding (`safe` in JSON) includes an edit you can test. A **review** finding has evidence only. A passing check covers the behavior your command exercises.

## Which edits can I test?

### Additional reductions in 1.5

`scan --deep --only simplify` tries single-expression arrows and literal object shorthand in JS/TS, [Python control flow](python-reductions.md) and [Go declarations](go-reductions.md). Skip this pass for projects that inspect exact source text. Review line-length limits, profiler line numbers and generated API documentation before accepting a change.

`--deep --only duplicate` also searches for [near duplicates](research.md#what-a-near-duplicate-score-means) in supported function bodies. The candidate search is bounded. An exact edit distance on normalized tokens explains a reported match. Similarity alone never produces an edit. Inline Rust test code still supplies usage evidence.

With `--graph`, [eligible JS/TS internal exports and closed groups of modules](graph.md) can enter verification. The separate `surface` report remains review-only. Language coverage varies by construct and project conventions.

The first 20 rows follow RedMonk’s ranking. [RedMonk, January 2026](https://redmonk.com/sogrady/2026/04/14/language-rankings-1-26/)

The final five rows cover Lua, Luau, Zig, Solidity and Elixir. The file column includes inputs that supply reference evidence only.

| Language    | Files                                       | Mode     | Eligible edits                                                                         | Limits                                                                                          |
| ----------- | ------------------------------------------- | -------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| JavaScript  | `.js .jsx .mjs .cjs`                        | Standard | Unreachable module-private declarations without detected initialization effects        | Value imports and private methods stay under review                                             |
| Python      | `.py .pyw .pyi`                             | Standard | Top-level functions beginning with `_`, including async functions                      | Decorators and computed defaults can block edits. Stubs supply references only                  |
| Java        | `.java`                                     | Deep     | Explicitly private methods in plain top-level classes                                  | Inheritance, annotations and reflective lookup                                                  |
| PHP         | `.php`                                      | Deep     | Private methods in a single plain class                                                | Traits, attributes and dynamic calls. Name matching ignores case                                |
| C#          | `.cs`                                       | Deep     | Explicitly private methods in plain classes                                            | Partial classes, attributes and framework callbacks                                             |
| TypeScript  | `.ts .tsx .mts .cts`                        | Standard | JavaScript rules plus private types and explicitly erased import bindings              | Imports with uncertain runtime effects stay under review                                        |
| CSS         | `.css`                                      | Deep     | Single-line literal `--_` custom properties in a top-level `:root` rule                | Computed values, CSS modules and dynamic property access                                        |
| C++         | `.C .cc .cpp .cxx .H .hh .hpp .hxx`         | Deep     | File-scope `static` functions with simple scalar signatures                            | Headers, templates, attributes and complex declarators                                          |
| Ruby        | `.rb .rake .gemspec`, `Gemfile`, `Rakefile` | Deep     | Instance methods following a bare `private` in a plain class                           | Edits require `.rb`. Inheritance and metaprogramming can block them                             |
| C           | `.c .h`                                     | Deep     | File-scope `static` scalar helpers in `.c` files                                       | Lowercase `.h` uses the C grammar. Headers and ambiguous macros stay out of edits               |
| Swift       | `.swift`                                    | Deep     | Private free functions and direct methods in plain classes or structs                  | Extensions, selectors, attributes and conditional compilation                                   |
| Go          | `.go`                                       | Standard | Unexported functions without receivers or apparent import dependencies                 | Methods, dot imports and possible last uses of imports                                          |
| R           | `.R .r .Rscript`                            | Deep     | Dot-prefixed file-scope helpers assigned with `<- function(...)`                       | Startup hooks, nested functions and indirect lookup                                             |
| Shell       | `.sh .bash .zsh`                            | Deep     | Underscore-prefixed helpers in standalone Bash or sh scripts with a recognized shebang | Sourcing, exports and computed commands. Zsh uses the Bash grammar and receives no edits        |
| Kotlin      | `.kt .kts`                                  | Deep     | Private file-level functions and direct class or object methods                        | Scripts, extension receivers, annotations and operator functions                                |
| Scala       | `.scala`                                    | Deep     | Private methods in plain top-level classes or objects                                  | Case classes, implicit parameters and macros                                                    |
| PowerShell  | `.ps1 .psm1`                                | Deep     | `private:` or underscore-prefixed functions in standalone `.ps1` scripts               | Modules, profiles, aliases and script blocks. Name matching ignores case                        |
| Dart        | `.dart`                                     | Deep     | Underscore-prefixed functions and direct methods in plain classes                      | Part files, annotations and generated code                                                      |
| Objective-C | `.m .mm`                                    | Deep     | File-scope `static` C helpers with simple scalar signatures                            | Objective-C methods and runtime selector dispatch                                               |
| Rust        | `.rs`                                       | Standard | Private free functions at file scope                                                   | Visibility modifiers, attributes, external ABIs and macro calls                                 |
| Lua         | `.lua`                                      | Deep     | Chunk-level `local function` declarations                                              | Assignment forms, table members and environment lookup                                          |
| Luau        | `.luau`                                     | Deep     | The same local declarations in Lua-compatible syntax                                   | Luau-specific syntax such as typed signatures may fail to parse                                 |
| Zig         | `.zig`                                      | Deep     | Private file-scope scalar functions with plain bodies                                  | `build.zig`, exports, calling conventions and reflective builtins                               |
| Solidity    | `.sol`                                      | Deep     | Private `pure` or `view` helpers in plain contracts or libraries                       | Inheritance, modifiers, proxies and low-level dispatch. Check bytecode and deployment addresses |
| Elixir      | `.ex .exs`                                  | Deep     | Single-clause `defp` functions in a plain module in `.ex`                              | Scripts, macros, module attributes and generated definitions                                    |

For Python, Go and Rust, `--deep` also reports potentially unused imports or Rust `use` bindings for **manual review**. A static scan can miss import side effects, package names or trait dispatch.

## How references affect a finding

JavaScript and TypeScript use compiler symbols. Exports, executable statements and retained declarations keep the bindings they reference. Run the project's own type checks to cover its compiler settings.

Other languages use Tree-sitter syntax trees and project-wide name matching. A reference in a string, comment, template, test, generated file or protected source can keep a helper. Documentation-only mentions prevent automatic edits. Files omitted from discovery cannot supply evidence.

Connected private helpers can form one finding. If `_odd` and `_even` call each other and have no outside references, one finding can cover both edits. A caller in a test keeps the cycle. Attached comments, reflection, unreadable sources or incomplete parses can block edits. Review scan warnings before relying on the results.

Duplicate functions and uncertain simplifications stay under manual review. The optional [graph pass](graph.md) can propose removing an isolated JS/TS module group after checking known roots and importers. Python, PHP, Ruby, Lua, Luau and Dart check mentions of module names and their declarations. Private naming conventions alone cannot establish that external consumers have stopped using a name.

The [25 sample cases](evidence/languages.json) record one synthetic example per language. Each edited sample parsed again, and a reference in the corresponding control prevented the edit. These checks cover the examples only. Use a trusted project build and tests before applying changes.
