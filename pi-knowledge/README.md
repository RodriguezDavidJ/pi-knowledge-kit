# PI System & CONNECT Knowledge

AVEVA's PI System and CONNECT documentation, captured locally as a markdown tree, plus
the user's own field notes, if any. Whatever the task (answering a question, working on a live
system, generating AF or display structures), find the topic that documents
the exact feature before acting. The docs are the authority. Prior product
knowledge picks search terms, not answers.

## Layout

- **Domains** (top folders), each with a hand-written routing `index.md` and a
  generated `catalog.md` (one line per topic: `path | title | summary`, or just
  `path | title` where no summary was generated):
  - `pi-server/`: the core server, Data Archive (historian) and Asset Framework
  - `visualization/`: PI Vision, DataLink and other client tools
  - `data-ingress/`: interfaces, connectors, adapters, edge, CONNECT agents
  - `developer/`: PI Web API, OMF, AF SDK getting started
  - `connect/`: the CONNECT cloud platform and its data services
- **Bundles**: one product manual per folder under its domain
  (`pi-server/af-pse/` = Asset Framework and PI System Explorer). Folder names
  are short aliases, unique across the corpus.
- **Topics**: one per file, filename = slug. A topic with children is a folder
  with its own content in `index.md`.
- **`notes/`**: field notes. Facts the docs leave out or get wrong, each
  confirmed in practice. May be empty. See `notes/index.md`.

## Finding a topic

Search with the task's own words ("average", "time range"), not the answer you
expect (`TagAvg`). Searching for the expected answer only finds what you
already knew and hides simpler mechanisms.

1. **Catalogs** (default). One pass over every title and summary. Pick the
   domain from the Layout list and search its catalog together with the
   notes: `grep -i average pi-server/catalog.md notes/catalog.md`. Search
   `*/catalog.md` only when the area is unclear, because the full set is noisy.
   If the lines have no summaries, only titles and paths can match: try several
   words for the same thing, then go to steps 3 and 4 sooner.
2. **Titles**, for a distinctive identifier (`piartool`, an error message):
   `grep -ril '^title:.*piartool' .` A title hit is the topic *about* the thing.
   A body hit only mentions it.
3. **Tree**. Browse from a domain `index.md` for broad questions. When the task
   names a feature or object type (a PI Point data reference, a notification
   rule), list that feature's own section. It shows built-in options a keyword
   search misses.
4. **Body text**, last and narrowly scoped. Corpus-wide body search floods with
   reference pages. Search one bundle or section.

The examples use `grep`; any text search works. Some paths are longer than 260
characters, which older Windows tools can't open.

How-to tasks usually have several mechanisms. An attribute average, for
example, can come from a PI Point retrieval method, a Formula data reference,
an analysis or a PE point. Check the named feature's own options before
reaching for a heavier subsystem, and prefer the lightest one that works.

Open only what the task needs. A topic's `summary` lets you triage it without
reading the body.

## Answering

- Cite the topic you relied on. If the docs are silent or ambiguous, say so,
  and keep what you infer separate from what is documented.
- If a topic's `inbound` lists a `notes/…` entry, read that note. It may
  correct or extend the topic.
- These docs describe the current release (see `source_tags`). The system in
  front of you may run an older version, so flag differences that matter.
- Tested something the docs don't cover, or the user confirmed it worked?
  Offer to record it as a note (`notes/index.md` says how).

## Links

- `[[slug]]` / `[[slug|text]]`: same bundle. Find it at
  `{bundle}/**/{slug}.md` or `{bundle}/**/{slug}/index.md`.
- `[[alias/slug]]`: another bundle, found the same way under `*/{alias}/`.
  `notes/slug` is `notes/{slug}.md`.
- Inside table cells the separator is escaped: `[[slug\|text]]`.
- `[text](aveva:bundle-id/page-id)`: the target manual isn't captured. Look
  it up on docs.aveva.com if needed.

Path-pattern tools that match from the corpus root need a leading `**/` for
bundle-relative patterns (`**/data-ingress/interfaces/*`).

## Frontmatter

- `title`
- `summary`: one-line triage. Optional: the corpus may have been built without
  summaries, and stubs, release notes, generated indexes and very short pages
  never have one. A missing summary says nothing about the page.
- `source_tags`: product and version.
- `related` / `inbound`: outgoing and incoming links.
- `capture_status`: `captured`, `partial` or `pending`. A `pending` file is a
  stub that exists so links resolve. Don't treat its body as real.
- Notes have `kind: "note"`, plus `evidence` (`tested` or `reported`),
  `verified` (date) and `applies_to` (product and version).

Files without frontmatter (this README, `index.md` and `catalog.md` at domain
level) are curated or generated. Everything else is captured from the docs,
except `notes/`.
