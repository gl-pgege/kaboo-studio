# Changelog

## 0.4.2 (2026-12-26)

- Published by GitHub Actions with npm provenance (Trusted Publishing) instead of from a laptop: each release
  links to the commit and the run that built it. No code changes.

## 0.4.1 (2026-12-25)

- E2B: the studio refuses to start when `E2B_SANDBOX_URL` names a host other than localhost or an IP. E2B's proxy
  reads the sandbox from headers only for those (a laptop's tunnel) and reads any other host as
  `<port>-<sandbox>.<domain>`, so every command failed ("Invalid sandbox port"); a deployment sets `E2B_DOMAIN`.
- E2B: a sandbox that was made but can't be reached is stopped at once (it used to hold its memory until it timed
  out), and the command answers that the sandbox service is down and the agent should stop and tell the person
  (503 `WORKSPACE`), instead of "The studio hit an unexpected error", which agents retried.

## 0.4.0 (2026-12-22)

Includes 0.3.0 (E2B workspaces), which was not published on its own.

- A `studio` program inside sandboxes. With `STUDIO_SANDBOX_URL` set (the engine's address as sandboxes reach
  it), the shell runs every command as written: studio commands work after heredocs, in pipes
  (`studio check | grep contrast`), with `||` and `&&` on their real exit codes, in loops and in scripts. Each
  shell command gets a token valid only while it runs, for its design and caller; the engine saves what the
  command has changed so far, then runs the studio command inside the command's change lock (now re-entrant
  across studio tasks), and screenshots join the command's answer. Without `STUDIO_SANDBOX_URL` the splitter
  stays. New route: `POST /_studio/sandbox/command`.
- Edits come back in about half a second with their type and lint results (they took 3.5–4.5 s). The type
  checker and lint daemon start as their own processes (the type checker's pid used to be npx's), are restarted
  when they die (a dead lint daemon used to fall back to a cold ESLint run on every edit, silently), write their
  logs in append mode, and run at the same time. A restart is logged.
- TypeScript 7: a design with `typescript7` (`npm:typescript@7`) next to its `typescript` is type checked by the
  native compiler.
- `studio check` looks at up to four routes at once, each in a clean browser context (about 8 s, was 12–15 s), and
  runs the build without npx. Stage timings: `check-build`, `check-upload`, `check-browser`.
- E2B: a full machine pauses the studio's least recently used sandbox (unused for 30 s or more) to make room, then
  waits up to `STUDIO_E2B_CAPACITY_WAIT_MS` (6 minutes) instead of failing; a sandbox keeps the network rules it
  was made with and is replaced when they change; sandbox addresses are read when used, so a host can change
  them without a restart; a sandbox reattached by a newer engine gets that engine's toolchain scripts.
- `kaboo-studio-e2b-template` builds 4 GB sandboxes (a stale copy built 8 GB ones, halving how many fit).

## 0.3.0 (2026-12-20, not published)

- E2B workspaces (`STUDIO_WORKSPACES=e2b`): design sandboxes on E2B
  Firecracker microVMs (self-hosted or E2B's cloud). An idle sandbox is paused
  with its memory instead of stopped, so checkers, the dev server and
  node_modules survive and the next command resumes it in about 0.3 s; sessions
  end after a day unused (`STUDIO_SESSION_IDLE_MS`). Outbound network is denied
  except `STUDIO_E2B_ALLOW_OUT` (default: the package registry). Settings:
  `E2B_API_URL`, `E2B_SANDBOX_URL`, `E2B_API_KEY`, `STUDIO_E2B_TEMPLATE`,
  `STUDIO_E2B_IDLE_MS`. Docker and Code Interpreter are unchanged and still the
  default.
- `kaboo-studio-e2b-template <template dir>` builds the E2B template with the
  sandbox tools and the storefront template's node_modules; a sandbox whose
  lockfile matches skips the install.

## 0.2.14 (2026-12-16)

- Screenshots stay within the size a model accepts. A whole-page phone shot
  was taken at the phone's pixel ratio, so a page cut at 6000 CSS px became a
  12,000 px picture, which Bedrock refuses (8000 px a side), ending the agent's
  turn. Whole-page shots, and element shots that would be too large, are now
  taken at one pixel per CSS pixel and cut at 6000.
- `studio open <path> --phone --desktop` looks at the page on both screens in
  one call: both outlines, and both screenshots with `--screenshot`. The page
  stays open on the desktop. The `studio` help lists `--phone` and `--desktop`,
  and `studioPreviewShot`'s description shows how to ask for both.

## 0.2.13 (2026-12-16)

- A sandbox the provider has ended (AgentCore's "session … is not active") is
  replaced, and the command runs again in the new one, once; calls failing
  together share one replacement. The ended session is marked stopped and never
  handed out again, and a request arriving while an idle session stops gets a
  fresh one.

## 0.2.12 (2026-12-14)

- A preview left open longer than its token lasts keeps working. A request the
  studio refuses for an expired token asks the host page for a fresh one
  (`token-expired`), and is sent again with it; the page's data calls, module
  loads and update stream all move to the new token, with no reload, so nothing
  the reader drafted is lost. The page asks only a host that posted
  `renews-token`, and a host answers `token` with the new token, or with null
  when it has none, which lets the refusal stand. Hosts that do not take part
  see what they saw before.

## 0.2.11 (2026-12-14)

- A change's type check reads its own pass of the type watcher. A pass that was
  already running when the change was written finished after it and was taken
  as its answer, so a change that added a type error could report "no errors",
  most often right after health had drawn the page and the watcher lagged
  behind. Only a pass whose start comes after the change now counts
  (`typesSince` in `toolchain/sync.mjs`).

## 0.2.10 (2026-12-01)

- `saveStudioDesignFiles` takes `quiet` for values the open pages already show,
  such as a person's scenario inputs. A quiet save still makes a version, but
  skips the type and lint check, and the preview takes new copies of the changed
  modules without re-evaluating what imports them: the page is not redrawn, so
  open popovers stay open and charts keep their state. Each changed module's
  exports go out as a `studio:module-updated` window event, so every open view
  of the design can apply the new values. A change that needs a reload anyway
  (root, routes, packages, a deletion or a new vendor bundle) reloads as before.

## 0.2.9 (2026-11-10)

- A change that touches many files no longer fails with "Unexpected end of
  JSON input". The lint daemon wrote its answer in place and the sync script
  read it as soon as the file appeared, so a long answer could be read half
  written and the whole command failed. The daemon now writes its answer, and
  the sync script its request, to a temporary file renamed into place, and an
  answer that cannot be read is linted again directly.
- An error the toolchain reports on a workspace's stderr is reported as itself.
  The answer was looked for on stdout only, so a failed sync in an AgentCore
  workspace read as "The workspace did not answer", with the error buried in
  the output.

## 0.2.8 (2026-11-09)

- `edit` runs however its script is reached. 0.2.7 ran it only when the path
  it was given matched the module's URL exactly, so a path through a symlink,
  or with a character a URL escapes, ran nothing and still exited 0. Its block
  parser, applier and report are exported, and importing the script runs
  nothing.

## 0.2.7 (2026-11-09)

- `STUDIO_CODEARTIFACT_REGION` names the region of the CodeArtifact domain
  sandboxes install from, and defaults to `AWS_REGION`. CodeArtifact is not
  offered in every region, so a studio in ca-central-1 can now use a domain in
  us-east-1. Before, the token was always asked for in the studio's own region.

## 0.2.6 (2026-11-04)

- Health draws the home page once, at desktop width, after the compile, type
  and lint errors, which come first and stop it drawing. On that one page it
  records what the page threw, runs the host's `CheckPack` and takes a picture
  of the whole page: `outcomes` and `image` are new on `StudioDesignHealth`.
  Before, it drew the page at phone width, and the host ran its checks and took
  its picture in two more page loads.
- An assistant's change that is free of those errors starts the drawing in the
  background, so health is usually answered at once. A newer change replaces a
  drawing still running, and a drawing answers one health call: the next draws
  the page again, so data that changed outside the design shows.
- Health never waits on the page's data. A query that failed is named, and a
  query still running is named in `loading` with how long it has run, while
  the drawing finishes in the background for the next ask.
- A version is no longer checked for production when it is made, and
  `STUDIO_AUTO_CHECKS` is gone: deployments still run the check.
- A change no longer waits up to 5 s for an open preview to render it, except a
  person's own save.
- Pages settle without the fixed 100 ms pause and second wait.
- `studio screenshot` is gone: health's picture replaces it. The page hints
  point at `studio open` instead.

## 0.2.5 (2026-11-03)

- Health returns every problem it found instead of the first 25, so a host can
  show some and say how many more there are.
- A full-page screenshot of a page taller than 6,000 px says how tall the page
  is and how much the picture shows, instead of clipping it silently.

## 0.2.4 (2026-10-31)

- Terminal commands get `edit <file>`, which replaces exact text from
  search/replace blocks on standard input. Each search must match exactly once,
  the blocks of one call apply together or not at all, and the reply shows each
  changed region with its line numbers, so an agent no longer reads lines back
  to find the numbers a `sed` edit needs. `toolchain/edit-cases.json` holds its
  test cases, for a host that offers `edit` on another machine.
- A command the machine lacks says what to use instead and exits 127. The text
  comes from `STUDIO_HINT_<command>` in the design's environment; `python3` and
  `python` have one by default, and a command the machine has is never hidden.
- A changed file that is not valid UTF-8 text is refused and put back as it
  was.

## 0.2.3 (2026-10-27)

- A terminal command holds up to 100,000 characters, up from 20,000, so one
  command can write several files. The toolchain runs it from a script file
  instead of a `bash -c` argument, which Linux caps at 128 KB.
- The agent's preview page opens only when a browser command needs it. Before,
  the first terminal command, or warming a design for chat, opened it, and every
  later change re-rendered it and ran its queries again for a page nobody was
  looking at. A command's preview result is `no-preview` when no page watches
  the design; health still draws the page.

## 0.2.2 (2026-10-27)

- Health, screenshots and outlines wait on what the page says about itself. A
  preview page is ready when its root has rendered, no request is pending and
  no element is `aria-busy="true"`, checked twice 100 ms apart. When it is not
  ready within 15 s, the result says what was still loading, naming busy
  elements by their nearest `aria-label`. Before, the timeout was swallowed and
  every capture waited a fixed second.
- Screenshots wait for two identical frames, as Playwright's `toHaveScreenshot`
  does, instead of a fixed sleep. They take at most 3 s, and say so when the
  page kept changing. Pages load with reduced motion. `StudioImage` has
  `notes` for what a picture may not show.
- Failed requests to the host's declared API (`hints.api`) are reported even
  under `/_studio/`, with the reason the response gave (`{message}` in the
  `status` hint). Before, a host whose data path sat under `/_studio/` got no
  report of failed data at all.
- `withoutTokens` strips a preview token from any path, not only from preview
  and check paths.
- A media hint's `path` matches the way an API hint's does: as the start of a
  path, followed by `/`, `?` or the end. Before, any URL containing the text
  matched.
- Version checks follow the host instead of assuming a shop.
  - **Pages:** a check visits the pages the build prerendered, up to eight, and
    runs axe and the host's `CheckPack` on each. Before, it visited a product
    page, a collection page and `/cart`, and ran the host's checks only on a
    product page. A dashboard therefore never passed, failing on "a product
    page to test on".
  - **Host data:** failures of the host's declared API are not counted, because
    the static build has no preview data.
  - **Headings:** the heading rule is gone, as axe already checks accessibility.
  - **`CheckPack.run`:** its second argument is the page's URL.

- Stage timings cover the toolchain's own phases (`toolchain-types`,
  `toolchain-lint`, `toolchain-compile`, …), the render half of
  `studioDesignHealth` (`health-render`) and screenshots (`screenshot`).
  Before, the toolchain returned its timings and nothing read them.
- Checks that did not run say so. Three cases used to read as "no errors":
  - a type check killed at its 300 s limit or crashing;
  - lint that hit ESLint's fatal exit or returned unreadable output;
  - route types that could not be generated.

  Each now comes back as a diagnostic that says it was not checked.

## 0.2.1 (2026-10-26)

- An agent page that fails, such as a browser that cannot launch, rejects only
  for its caller. Before, the queue's cleanup left a second rejection unhandled,
  and Node stopped the whole service.

## 0.2.0 (2026-10-26)

- `STUDIO_DIAGNOSE_ON_CHANGE=false` checks on demand. A command or save
  compiles only what it touched and publishes the preview without waiting for
  it to render (`status: 'published'`), and its result says it was not checked
  (`diagnosed: false`). `studioDesignHealth` runs the full check of the latest
  draft once and keeps it for that tree. The default still checks every change.
- The sandbox reads a missing pid file as a stopped process. Before, it took a
  missing lint daemon for a running one and waited 8 s for its answer.

## 0.1.0 (2026-10-25)

The studio engine, extracted from EndofSzn's storefront studio into a library
any product can host.

- `StudioModule.forRoot({ host })` mounts the engine; `SiteDirectory`,
  `EventSink` and `CheckPack` are the host's ports.
- The contract, the preview app, the sandbox toolchain, the `studio`
  migrations and the edge router ship in the package.
- Names a template or kit depends on come from `STUDIO_BRAND_ID`, and the
  template, kit and checks from `STUDIO_TEMPLATE_NAME`, `STUDIO_KIT_PACKAGE`
  and `STUDIO_TEMPLATE_CHECKS`; the preview's messages come from the host's
  preview config.
- An assistant's file save keeps its run's hold, as its commands do, and
  leaves the version to the run's end. Stale whole-file writes still come back
  as conflicts.
