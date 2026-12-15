---
name: pi-knowledge
description: AVEVA PI System and CONNECT documentation plus the user's own field notes, captured and searchable locally. Use for ANY question or task involving PI System products — Data Archive (PI points/tags, archives, piconfig, backups, buffering, collectives), Asset Framework (elements, attributes, templates, data references, substitution parameters, event frames, analyses, backfilling, notifications), PI Vision, DataLink, PI Web API, interfaces, connectors, adapters, CONNECT data services, licensing, installation, troubleshooting — before answering from memory, even when the question seems simple. Also use alongside live PI System tools when a task needs what a feature means or how it is configured.
---

# PI System documentation corpus

<!-- installed by pi-knowledge-kit; setup rewrites this file -->

Corpus root: `{{CORPUS}}`

~7,300 doc pages, one topic per file. The docs are the authority; your own
knowledge picks search terms, not answers.

**Search a catalog first, never the whole tree.** Each domain's `catalog.md`
has one `path | title | summary` line per page. Grep it with the notes
catalog, in the task's words: `grep -i weighted pi-server/catalog.md notes/catalog.md`.
Domains: `pi-server/` (Data Archive, Asset Framework, analyses),
`visualization/` (PI Vision, DataLink), `data-ingress/` (interfaces,
connectors, adapters), `developer/` (PI Web API, OMF, AF SDK), `connect/`
(CONNECT cloud). A recursive body search of the root floods with reference
pages; don't.

On a miss: other words for the same thing; titles only
(`grep -ril '^title:.*piartool' .`); list the feature's folder or the domain
`index.md`; body search last, inside one bundle folder. `README.md` has link
syntax and frontmatter, for when you need them.

Cite the pages you used, and say when the docs are silent. If a page's
`inbound` lists `notes/…`, read that note. For live system state, use live
tools. When the user confirms something the docs don't cover, offer a field
note (`notes/index.md`).
