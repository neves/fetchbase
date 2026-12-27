# Local Markdown issue tracker

Use one directory per feature under `.scratch/<feature-slug>/`.

- Store the spec in `spec.md`.
- Publish each ticket as `issues/<NN>-<slug>.md`, starting at `01`.
  Create directories as needed. Fetch tickets by path or number.
- Record triage in a `Status:` line near the top using `triage-labels.md`.
- Append discussion under `## Comments`.

## Wayfinder

Keep notes, decisions so far, and open questions in `.scratch/<effort>/map.md`.
Use the same numbered issue files for child tickets. Include the question,
a `Type:` line (research, prototype, grilling, or task), and any dependencies
as `Blocked by: NN, NN`.

Choose the lowest-numbered open, unclaimed ticket whose dependencies are
all resolved. Save `Status: claimed` before starting. Append the result under
`## Answer`, set `Status: resolved`, and add a summary and link under
`## Decisions so far` in the map.
