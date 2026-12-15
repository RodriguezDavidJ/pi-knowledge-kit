# pi-knowledge-kit

*An unofficial, local knowledge kit for the PI System docs.*

![PI System Knowledge Graph](.github/hero.jpg)

Gives a coding agent (Claude Code, Codex and similar) a searchable local copy of
the AVEVA PI System and CONNECT documentation, so it answers from the docs and
cites them instead of guessing.

This repo contains **no AVEVA documentation**. You run a setup script, and it
captures 43 manuals from AVEVA's public docs site onto your own computer as
linked markdown, with routing pages and catalogs an agent can search. You can
add your own field notes: facts the docs leave out, confirmed in practice.

Not affiliated with or endorsed by AVEVA. AVEVA, PI System, PI Vision and CONNECT
are trademarks of their owners.

## Quick start

Paste this into Claude Code, Codex or a similar coding agent, and fill in the
folder you want it in:

> Set up https://github.com/RodriguezDavidJ/pi-knowledge-kit for me in
> ________ and follow its AGENTS.md.

On Windows, pick a short path such as `C:\pik`, because some captured pages
have very long paths. Your agent downloads the kit, runs setup (about 30
minutes) and tells you when it's ready. It then offers to add summaries, which
make search better. With Claude Code these use your sign-in, so no API key is
needed. Start a new agent session afterwards, then ask a PI System question.

## Set up by hand

The captured docs take about 40 MB of disk space (about 7,300 small files), plus
about 130 MB if setup downloads Node. Setup takes about 30 minutes. Nothing is installed system-wide.

1. Download or clone this repo. On Windows, keep the path short (`C:\pik`),
   because some captured pages have very long paths.
2. Run setup from the folder.

   Windows:

   ```
   powershell -ExecutionPolicy Bypass -File setup.ps1
   ```

   macOS or Linux:

   ```
   sh setup.sh
   ```

If it stops, run it again; it continues where it left off.

Setup uses Node 24.6 or newer if you have it, and otherwise downloads a private
copy from nodejs.org into `.runtime`. It then adds a small `pi-knowledge` skill
for Claude Code (`~/.claude/skills`) and Codex (`~/.agents/skills`) if it finds
them. It never overwrites a skill it didn't install. Use `--no-skill` to skip
that step.

## Use

Ask your agent a PI System question. With the skill installed it should look the
answer up from any folder. Other agents: open this folder in them; `AGENTS.md`
tells them what to do.

## Summaries (optional, recommended)

Every page can carry a one-sentence summary. Without them your agent can search
page titles and full text, but not a short description of each page, so it finds
things less reliably: "average" matches 18 PI Server catalog lines with
summaries and none without. They aren't included here because they are derived
from AVEVA's text, but you can generate your own.

Run `setup.ps1 summaries` or `sh setup.sh summaries`, the same way as setup. It
shows how much text it will send, and to whom, and asks before starting. If it
stops, run it again. `--only pi-server/af-pse` limits it to one manual.

- **With Claude Code** installed and signed in, it uses your Claude sign-in: no
  API key. All 43 manuals take about 15 minutes and count toward your plan's
  usage limits.
- **Otherwise** it asks for an Anthropic API key, hidden as you paste it and
  never saved. All 43 manuals with Claude Haiku 5.5 cost about $1. Run it in
  your own terminal so it can ask.
- For another model or an OpenAI-compatible service, including a local model,
  see `.env.example`.

## Graph view (optional)

Double-click `viz\live.cmd` on Windows (or run `viz\live.cmd` in a terminal /
`./viz/live.sh` on macOS or Linux; `setup.ps1 graph live` / `sh setup.sh graph live`
also works). It opens the docs in your browser as a 3D graph of 43 manuals and some 7,300
pages, and lights them up live as your coding agent works: a ping when a page
turns up in a search, a golden ring when the agent skims frontmatter or a catalog
summary, and a flare with synaptic edge pulses when it reads the page. It follows
the local session logs Claude Code and Codex already keep on your computer.
Nothing is installed and nothing is sent anywhere.

- Press `S` to open the Studio dock (timeline scrubber, aspect-ratio crop, and
  WebM export), `C` to clear the graph, feed and counters, `O` to toggle orbit,
  `A` for autopilot focus, `D` for a demo story, or `/` to search pages.
- `setup.ps1 graph replay` / `sh setup.sh graph replay` plays back your latest
  agent session that read the docs. Add `--speed 2` or `--loop`, or pass a
  session log path (`graph sessions` lists recent ones).
- `setup.ps1 graph` / `sh setup.sh graph` writes a standalone `viz/graph.html`
  that opens without a server.

The built graph holds page titles and summaries, so keep it to yourself like the
docs. Git ignores `viz/graph.html`.

## Update

`setup.ps1 update` or `sh setup.sh update` asks the docs site when each manual was
last published and captures again only those published since you captured them.
Add `--all` to capture everything again. Pages whose text hasn't changed keep
their summaries.

Setup fetches one page at a time with a short pause between pages, and stops if
the site's robots.txt no longer allows it. If the site stops answering or asks
it to slow down, setup waits (up to about 20 minutes in all) and then stops
rather than keep asking; run it again later.

## Field notes

`pi-knowledge/notes/` starts empty. It is for facts the docs omit or get wrong
that you have confirmed. Your agent will offer to add one when that happens;
`pi-knowledge/notes/index.md` has the rules. Your notes stay on your computer:
git ignores them, so back them up if they matter to you.

## Company networks

Setup uses the Windows proxy setting, or `HTTPS_PROXY` if it's set, and trusts
certificates in the system store. If the Node download is blocked, install Node
24.6 or newer some other way and run setup again. Proxies that require a Windows
sign-in may not work.

## Copyright

The captured pages are AVEVA's copyright. Keep them to yourself: don't publish,
commit or share them, including inside a skill or zip. Whether you may make a
local copy depends on your agreement with AVEVA and your local law, and checking
that is up to you. `.gitignore` keeps captured files out of git, and
`node tools/check-release.mjs` fails if any get in.

The code and routing pages in this repo are MIT-licensed. The libraries in
`tools/node_modules` (turndown, turndown-plugin-gfm, domino) carry their own MIT
and BSD licenses.

## Limits

- The manual list is fixed (`bundles.json`). Not included: the full AF SDK
  reference, PowerShell Tools, the PI SQL family and most individual interfaces.
- English, current versions only.
- Images stay as links to the docs site.
- The docs API is undocumented. If AVEVA changes it, setup will break until the
  converter is updated.
