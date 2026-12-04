# Field notes

Curated, not captured. Each note records one fact about PI System behaviour that
the official docs leave out, get wrong, or only imply, and that was confirmed
in practice. Notes are original writing. They are never copied from AVEVA docs
and never edited by the capture tools.

## When to read them

Notes appear in `notes/catalog.md` and in the `inbound` list of the doc topics
they extend. When a doc topic's `inbound` names `notes/<slug>`, read that note
before answering. It may correct or complete the topic.

## When to write one

Propose a note only when **all** of these hold:

- The docs are silent, ambiguous or wrong on the point (check first).
- The fact was confirmed, either by running it on a live system or by the user
  reporting that it worked. A plausible inference is not a note.
- It would help someone else. It is not specific to one site's configuration.

Ask the user before writing. Write it in your own words: quote no doc text and
name no clients, sites, hosts or people.

## Format

One note per file: `notes/<slug>.md`, slug = kebab-case of the title.

```
---
title: "<the claim, stated plainly>"
summary: "<one sentence a reader can triage from>"
kind: "note"
evidence: "tested"        # tested = reproduced on a running system
                          # reported = user confirmed it worked, not reproduced here
verified: "YYYY-MM-DD"
applies_to: "<product and version, as known>"
related: ["<alias>/<slug>", ...]   # the doc topics this note extends
---
**Finding.** What is true, and how to act on it.

**Evidence.** What was run or observed, on what version.

**Limits.** What was not checked. Where it may not hold.
```

`related` uses the cross-bundle link form, `alias/slug`. A note may link
another note as `notes/<slug>`. Leave `inbound` out. The backlinks tool
writes it.

After adding a note, run setup from the repo root (`setup.ps1` on Windows,
`sh setup.sh` elsewhere). With every manual captured it takes about a minute. It lists
the note in the catalog and on the linked topics, and checks the format.
