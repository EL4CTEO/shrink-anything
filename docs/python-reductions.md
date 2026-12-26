# Python control-flow reductions

Use `--deep --only simplify` to look for redundant nesting in Python functions. `--full` includes the same rules. Scanning parses source without importing it. Review the proposed control flow and run a trusted project check before applying changes.

```sh
shrink-anything --deep --only simplify --json scan
shrink-anything --deep --only simplify --id ID plan
shrink-anything --deep --only simplify --id ID verify -- python -B -m unittest discover -s tests -q
```

Replace `ID` with a finding ID or a comma-separated selection. Use the test command appropriate to your project. To apply the verified selection, repeat the last command with `cut` in place of `verify`. This checks the baseline and selected edits again before writing. Run `shrink-anything undo` to restore the most recent session.

## What changes

For example, the first two outcomes below both exit the function.

```python
def resolve(key):
    if key is None:
        raise ValueError("missing key")
    elif key in cache:
        return cache[key]
    else:
        value = load(key)
        return value
```

Only the remaining path can reach the load. Removing the final `else` puts that path one level closer to the left margin.

```python
def resolve(key):
    if key is None:
        raise ValueError("missing key")
    elif key in cache:
        return cache[key]
    value = load(key)
    return value
```

- **`simplify.python-guard`** checks every preceding branch. Each must end in `return`, `raise`, a loop transfer (`break` or `continue`), or another complete conditional proving the same property. The check looks through at most four nested conditionals. The fallback stays in its enclosing function, loop, exception handler or context manager. See [Python's control-transfer statements](https://docs.python.org/3/reference/simple_stmts.html#the-return-statement).
- **`simplify.python-elif`** folds an `else` whose only statement is a nested `if` into an `elif`. Subsequent alternatives keep their order. See [Python's if statement](https://docs.python.org/3/reference/compound_stmts.html#the-if-statement).
- **`simplify.python-condition`** joins two nested guards with `and` when neither has an alternative and the outer body contains only the inner guard. The outer test must yield a Boolean through identity, membership or `not`. Calls and overloaded equality comparisons alone do not qualify. The new header must fit in 79 characters including indentation. See [Python's Boolean operations](https://docs.python.org/3/reference/expressions.html#boolean-operations).

## Limits

These rules require a complete parse of editable `.py` or `.pyw` source. The statement must be inside a function, with a four-space indentation pattern. The pass skips stubs, direct class and module bodies, non-UTF-8 encoding declarations and candidates over 8,192 UTF-16 code units. It avoids comments in a candidate or immediately above it, explicit line continuations, tabs, assignment expressions, triple-quoted strings and multiline strings including debug f-strings. Common formatter suppression and source-inspection markers disable the pass for the file.

The pass skips candidates containing decorated definitions. Enclosing decorators must use the conventional spellings `@property`, `@cached_property`, `@staticmethod`, `@classmethod` or `@final`. This check assumes those names have their usual meanings.

Source line numbers can change, including in tracebacks, coverage reports and class metadata. If another tool reads exact source or depends on locations, protect those paths with `--exclude` or `.shrinkignore`. The scanner cannot discover all such consumers.

## Results on public projects

The [pinned runs](./evidence/python-unseeded.json) used unmodified checkouts. The table counts only the three rules above, selected together without overlaps. Byte savings measure Python source with the recorded checkout line endings.

| Project | Changed files | Edits | Bytes saved |
| --- | ---: | ---: | ---: |
| Flask | 3 | 7 | 162 |
| more-itertools | 1 | 10 | 212 |
| Requests | 1 | 2 | 32 |
| Click | 2 | 2 | 42 |
| HTTPX | 2 | 6 | 150 |
| pytest | 16 | 30 | 772 |
| Werkzeug | 5 | 7 | 183 |
| **Total** | **30** | **64** | **1,553** |

**Upstream test run.** On a disposable copy of [more-itertools](https://github.com/more-itertools/more-itertools/tree/dee080e17b6f9130c3e381f49578caa258e08a36), all ten edits to `more_itertools/more.py` passed as a group. The baseline and trial each ran 945 tests, with 927 passing and 18 skipped. The file fell from 182,799 to 182,587 bytes. After application, undo restored its original bytes. Only this project ran its upstream suite.

**Static checks.** All 30 transformed files parsed and compiled with CPython 3.15.3 at optimization levels 0, 1 and 2. Their syntax trees matched after normalizing the equivalent conditional forms and ignoring source positions. A separate comparison of compiled instructions, constants, names, flags and exception tables matched directly for 14 files after excluding location data. For the other 16, it matched after inserting blank lines for comparison only to align later source locations, including class line numbers. Rescanning the 30 files produced no further edits from these rules.

## Replay a scan

Use the clone template and pins in the [evidence file](./evidence/python-unseeded.json). The replay checks digests of the changed files before and after each in-memory edit. From the Shrink Anything source tree with development dependencies installed, set `SHRINK_PYTHON_CHECKOUT` to one checkout and run the test.

```sh
SHRINK_PYTHON_CHECKOUT=../field/more-itertools node node_modules/vitest/vitest.mjs run test/py-reduce.test.ts --maxWorkers=1
```

In PowerShell, set `$env:SHRINK_PYTHON_CHECKOUT = '../field/more-itertools'` before the command. This test is read-only and runs no upstream code. To repeat the runtime check on a trusted disposable copy, use the ten IDs under `runtime.accepted` with the verification command above and add `--max-runs 1 --timeout 90`. Different line endings change file hashes, IDs and savings.
