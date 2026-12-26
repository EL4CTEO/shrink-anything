---
description: Find unused code and review a verified change
argument-hint: "[trusted test command, e.g. npm test]"
---

Use the shrink-anything skill to inspect this project. The user supplied `$ARGUMENTS` as a possible test command.

Start with a read-only scan. Review the evidence and diff, then verify selected changes in a copy only when authorized to run that check. If there is no trusted test command, show the plan and stop before verification. Ask before writing unless the user already authorized the changes. Report the checks that ran, the bytes actually removed and how to undo a delivered change.
