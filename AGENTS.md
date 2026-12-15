# For agents

This repo builds a local copy of the AVEVA PI System and CONNECT docs for you to
search. The corpus is `pi-knowledge/`.

## Answering a PI System or CONNECT question

Read `pi-knowledge/README.md`, then the topics you need. If
`pi-knowledge/pi-server/catalog.md` doesn't exist, the corpus hasn't been
built; offer to set it up.

## Setting it up for the user

1. **Get the repo** into the folder the user named. If they named none, ask,
   suggesting `C:\pik` on Windows or `~/pik` on macOS and Linux. On Windows,
   warn them if the path is longer than about 20 characters, because some
   captured pages have long paths. Use `git clone https://github.com/RodriguezDavidJ/pi-knowledge-kit <folder>`,
   or without git, download and extract
   https://github.com/RodriguezDavidJ/pi-knowledge-kit/archive/refs/heads/main.zip.
   If the folder already holds this repo, use it: setup continues where it
   stopped. If it holds anything else, ask.
2. **Run setup** from that folder, in the background:
   `powershell -ExecutionPolicy Bypass -File setup.ps1` on Windows,
   `sh setup.sh` on macOS and Linux. It needs network access to
   docs-be.aveva.com, and to nodejs.org if Node 24.6+ isn't installed. It takes
   about 30 minutes; tell the user that, and report its `[n/43]` progress lines
   when asked. If it prints `Waiting ... then trying again`, the docs site is
   having trouble: leave it running, it waits up to about 20 minutes.
3. **If it stops,** show the user its message. For network or proxy problems,
   follow the message and "Company networks" in `README.md`. Otherwise run it
   again; it continues where it stopped.
4. **When it finishes,** report the `Skill installed:` lines, or a
   `Skill left alone:` line and what it asks the user to do. Tell the user to
   start a new agent session so the skill loads.
5. **Offer summaries,** which make search much better (see "Summaries" in
   `README.md`). Run `setup.ps1 summaries` or `sh setup.sh summaries` and show
   the user the estimate it prints. If it says to run again with `--yes`, do
   that in the background only after the user agrees; it uses their Claude
   plan or API credit. If it instead prints a command for the user's own
   terminal, give them that command: it asks for an API key there. Never ask
   for a key in chat or write one to a file.

## Rules

- Never edit captured pages (files with `capture_status` in their frontmatter);
  fix the converter in `tools/capture.mjs` and capture again. Field notes in
  `pi-knowledge/notes/` are hand-written: follow `notes/index.md`.
- Never commit, upload or share captured pages or catalogs. They are AVEVA's
  copyright. `node tools/check-release.mjs` must pass before any commit.
