# How Shrink evaluates JavaScript, TypeScript and duplicate code

The [language coverage](languages.md) table lists which rules can propose edits. Confidence applies to a particular change. Even a `safe` edit still needs a check that exercises the affected behavior.

## Which declarations can disappear together?

```js
const trim = value => value.trim()
const oldTitle = value => trim(value).toUpperCase()
const preview = value => oldTitle(value)
export const title = value => trim(value)
```

The exported `title` keeps `trim` live. Shrink groups `preview` and `oldTitle` into one `ts.unreachable-group` finding. Deleting just `oldTitle` would leave a broken call. The same grouping handles mutual recursion.

The TypeScript checker resolves symbols, so a parameter named `trim` in another function can shadow the outer binding. Shrink also resolves the value behind object shorthand such as `{ trim }`. It keeps all variables in one declaration statement together.

Creating `preview` does not call `oldTitle`. Shrink keeps an initializer like `const handle = open()` because it calls `open` during module loading. Property reads, spreads and computed keys can also run code. An `eval` identifier or `with` statement suppresses the module’s declaration pass. JSDoc, JSX factories and compiler directives can keep individual declarations.

## Where the evidence stops

| Rule | What can prevent a cut? |
| --- | --- |
| `ts.unused-import` | Only explicit type bindings qualify. A value import can initialize a module. Even a type-only import can bring global declarations into the project. |
| `ts.unused-private-method` | Constructors, fields and retained members can reference methods, including through `#handle in obj`. Classes with decorators, inheritance, computed members or static initialization are skipped. Reflection and indirect dispatch keep this rule review-only. |
| `ts.unreferenced-module` | The default pass reports potential orphans for review. The separate [project graph](graph.md) can propose edits for isolated groups after tracing entry points. Missing roots and custom loaders can hide consumers. |

Preflight compares syntax and binding diagnostics on changed files. Include the project’s own type check, build and relevant tests in verification. Removing the last JSX expression can change generated runtime imports. Shrink also flags TypeScript groups that use value imports for review because the compiler may omit a newly unused import.

## How to read a clone match

Tree-sitter compares named function bodies independently of the TypeScript checker. It skips protected files and declaration files. A parser warning can limit clone coverage even when symbol analysis succeeds.

`duplicate.body` matches syntax after ignoring formatting, comments and optional semicolons. `duplicate.structure` also allows consistent renaming of recognized parameters and locals in JavaScript, TypeScript and Python. Both consider parameter count. Strings, operators and unresolved names retain their spelling. Multi-statement blocks need at least eight substantive tokens. Other bodies need fourteen.

Compare defaults, captured values and receiver binding before extracting a helper. Identical names can refer to different values. Clone findings are review-only. Their byte counts sum the additional bodies before the cost of a shared helper and its calls.

`--deep` also compares similar functions with different bodies. It uses a bounded search to choose candidates, then checks the exact token edit distance within the similarity threshold. This search can miss pairs. [Read the matching rules and limits](research.md#what-a-near-duplicate-score-means).

## A syntax-only trial on Vue

At [Vue revision `2f58b13`](https://github.com/vuejs/core/blob/2f58b13776679d67f1de87f45e148d72ea73ef9e/scripts/release.js#L92-L103), the only occurrence of `isCorePackage` across 710 files was its declaration. The checker found no callers or other references. Removing the unexported arrow function left package enumeration and release dispatch unchanged in the source.

In a disposable copy, the edit removed **265 bytes across 12 lines**. Both versions passed `node --check scripts/release.js`. Undo restored all 710 file hashes. The release script never ran. The trial established syntax validity and reversibility only. The edit left two adjacent blank lines, and the trial did not check formatting.
