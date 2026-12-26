# Review a scan offline

From the project root, save the report alongside the checkout. Keeping it outside the scanned tree avoids changing the project fingerprint. Choose a new filename each time.

~~~sh
shrink-anything report --format html --out ../shrink-review.html
~~~

Open the file in a browser with JavaScript enabled. The viewer works offline. Before sharing it, check the project name, relative paths, symbols, warnings and evidence for sensitive details. The report omits source files and edit instructions.

## Build a shortlist

- Press `/` to search. Use `Tab` to reach a finding and `↑` or `↓` to move between rows. On narrow screens press `Enter` to expand a finding.
- Press `X` on a **Ready** row or `Space` on its checkbox. **Select page** checks eligible rows on the current page. Up to 100 selections survive filtering, sorting and page changes. Reloading clears them.
- **Overlap** marks an alternative you can preview separately. **Review** items have no automatic edit. The shortlist counts only independent edits and estimates potential savings before tests.

## Preview and verify

Open **Review commands** and expand the total to inspect or remove individual edits, including hidden selections. Copy the read-only plan and review its diff first. If clipboard access fails, use `Ctrl+C` or `⌘C` on the selected text.

Run commands in the same project folder. Restore any original `--only` and `--exclude` options after `shrink-anything`. The report omits their values. Replace the entire `<trusted-check>` placeholder in the verification template with a command you trust. Checks run in temporary copies [with your permissions](safety.md). If the fingerprint or IDs are stale, generate a fresh report.

For a separate [export review](surface.md), use `shrink-anything surface --format html --out ../surface.html`. Its Explain commands include `--surface`. These findings are review-only.
