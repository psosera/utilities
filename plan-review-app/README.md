# plan-review

A small Google Docs-style web app for reviewing Markdown plans. An AI agent
launches it when it needs a human to look at a plan. The reviewer edits the plan
(edits show up as tracked changes against the original), leaves inline
comments, answers any questions the agent asked, and clicks **Accept** or
**Request changes**. The browser tab closes, the process exits, and the result
goes to stdout with a matching exit code.

It has no dependencies. It needs Node.js ≥ 18.3 and a browser, and the whole
app is about 130 KB of plain JS, CSS and HTML.

```sh
plan-review plan-review-app/examples/sample-plan.md   # from the utilities folder
plan-review --questions plan-review-app/examples/sample-questions.json \
  plan-review-app/examples/sample-plan.md             # with questions to answer
```

### Putting it on your PATH

The command is `plan-review` at the root of the utilities repository, next
to this folder: a small bash wrapper that finds Node, checks its version and
runs the app. With the utilities folder on your PATH there's nothing to
install. Otherwise, symlink the wrapper into a directory on your PATH (it
follows symlinks back to this folder):

```sh
ln -s /path/to/utilities/plan-review ~/.local/bin/plan-review
```

The wrapper uses the first `node` on PATH (18.3 or newer). Set
`PLAN_REVIEW_NODE=/path/to/node` to use a different one. `npm install -g .`
in this folder also works, if you prefer npm.

## Command line

```
plan-review [options] <file.md | ->

  -t, --title <text>      Title shown in the header (default: file name)
  -f, --format <fmt>      Output format: json (default) or text
  -o, --output <file>     Also write the JSON result to this file
  -w, --write             Save the edited plan back to the input file
  -r, --replies <file>    The agent's answers to open comments: {"C1": "..."}
      --questions <file>  Questions for the reviewer (see "Questions" below)
      --review-file <f>   Where comment threads and answers are kept between
                          rounds (default: <file>.review.json next to the plan)
      --no-review-file    Don't load or save comment threads and answers
      --no-open           Don't open a browser; just print the URL to stderr
      --timeout <sec>     Cancel the review after this many seconds

  Remote access (see "Reviewing from another machine"):
      --host <addr>       Address to listen on (default: 127.0.0.1)
  -p, --port <n>          Port (default: random free port)
      --public-url <url>  URL the reviewer's browser uses to reach the server
      --grace <sec>       Allowed disconnection before cancelling
                          (default: 5 locally, 120 remotely; 0 = never)
```

Use `-` to read the plan from stdin. The review URL is always printed to
stderr, so stdout carries only the result. Set `PLAN_REVIEW_BROWSER` (or
`BROWSER`) to choose the browser command.

### Exit codes

| Code | Status              | Meaning                                                            |
|------|---------------------|--------------------------------------------------------------------|
| 0    | `accepted`          | Plan approved, possibly with edits, comments and answers to take into account. Every required question was answered |
| 2    | `changes_requested` | Revise the plan per the edits, comments and message, then ask again |
| 3    | `cancelled`         | Tab closed, `--timeout` hit, or the process was interrupted        |
| 1    | error               | Bad arguments, unreadable file, etc.                               |

### Output (JSON)

```json
{
  "status": "changes_requested",
  "file": "/abs/path/plan.md",
  "round": 2,
  "modified": true,
  "written": true,
  "threadsFile": "/abs/path/plan.md.review.json",
  "message": "Optional note from the reviewer (sent with Request changes)",
  "answers": [
    { "id": "store", "question": "Where should the token buckets live?",
      "required": true, "answered": true, "value": "Redis" },
    { "id": "tiers", "question": "Which tiers should be limited first?",
      "required": true, "answered": true, "value": ["Free", "Pro"], "other": "Students" },
    { "id": "flag", "question": "Feature flag name", "required": false, "answered": false, "value": null }
  ],
  "threads": [
    {
      "id": "C1", "status": "open", "line": 12, "endLine": 12, "quote": "Redis",
      "needsResponse": true,
      "messages": [
        { "author": "reviewer", "round": 1, "text": "We already run memcached." },
        { "author": "agent", "round": 2, "text": "Memcached lacks atomic token buckets; keeping Redis." },
        { "author": "reviewer", "round": 2, "text": "OK, but document the Redis dependency." }
      ]
    }
  ],
  "diff": "--- a/plan.md\n+++ b/plan.md\n@@ ... unified diff ...",
  "annotated": "...the plan with line numbers, each open thread under its line...",
  "plan": "# Full edited plan ..."
}
```

- `answers` has one entry per question passed with `--questions`, in order.
  `value` is the chosen option's label, a list of labels for a `multiSelect`
  question, or the typed text for a question without options; `null` (or
  `[]`) when unanswered. `other` holds the reviewer's own answer when they
  picked **Other**. An accepted plan always has every required question
  answered.
- Thread `line`/`endLine` refer to the **edited** plan. If the commented text
  was deleted, the thread gets `"anchorDeleted": true` and `quote` holds the
  text it was on.
- `needsResponse` is true for open threads whose last message is the
  reviewer's.
- `annotated` is the edited plan with line numbers, with each open thread
  printed under the line it refers to:

  ```
  12  2. Store buckets in Redis so limits are shared across all API pods.
      >>> [C1] on "Redis" (needs your response)
      >>>   reviewer (round 1): We already run memcached.
      >>>   agent (round 2): Memcached lacks atomic token buckets; keeping Redis.
  ```

  That way the agent sees each piece of feedback next to the text it's about,
  instead of matching line numbers against a separate list.
- A `cancelled` result has a `reason` (`closed`, `timeout`, `interrupted`) and
  includes whatever the reviewer had done so far. The page autosaves a draft
  to the server, so a reload doesn't lose work either.
- `--format text` prints the same information as readable text, with the
  answers under ANSWERS TO YOUR QUESTIONS and the annotated plan under PLAN
  WITH COMMENTS. This format is meant for LLMs.

### Questions

When a plan needs decisions from the reviewer (which option to take, a name,
who to notify), pass them with `--questions <file>` instead of writing them
as an "Open questions" list in the plan. They appear below the plan as a
form: radio buttons for a choice, checkboxes for a `multiSelect` choice, and
a text box for a question without options. **Accept stays disabled until
every required question is answered.** Pressing it anyway scrolls to the
first unanswered question and marks each one that's missing. The server
enforces this too. Request changes works at any time.

The file is a JSON array of questions (or `{"questions": [...]}`). The
shape follows Claude Code's AskUserQuestion tool:

```json
[
  {
    "id": "store",
    "question": "Where should the token buckets live?",
    "description": "Limits have to hold across all API pods.",
    "options": [
      { "label": "Redis", "description": "Already in our stack.", "recommended": true },
      { "label": "In-process memory", "description": "Per-pod limits only." }
    ],
    "other": true
  },
  { "id": "tiers", "question": "Which tiers first?", "options": ["Free", "Pro", "Enterprise"], "multiSelect": true },
  { "id": "flag", "question": "Feature flag name", "placeholder": "rate_limit_enabled", "required": false }
]
```

| Field | Meaning |
|-------|---------|
| `question` | The text to ask (required). Inline Markdown such as `` `code` `` and `**bold**` renders. |
| `id` | Stable id used in the result and across rounds. Letters, digits, `-`, `_`, `.`. Default `Q1`, `Q2`, ... by position |
| `description` | Optional help text under the question |
| `options` | Strings, or `{label, description?, recommended?}`. Omit for a free-text answer. `recommended` adds a badge. |
| `multiSelect` | Checkboxes instead of radio buttons (at least one must be ticked when required) |
| `other` | Adds an **Other** choice with a text box for the reviewer's own answer |
| `required` | Default `true`. Optional questions are labelled as such and never block Accept |
| `placeholder` | Hint text in the text box (or in Other's text box) |

An unknown field is reported on stderr and ignored, and a malformed file
fails with exit code 1 before the review opens.

The answers are saved in the review file next to the plan, together with
each question's text. Run the next round with a questions file that reuses
the same ids, and those questions start out filled in with the earlier
answers, so the reviewer only has to deal with what's new. Leave out the
questions the revised plan has already settled.

### Comment threads across rounds

The plan file never contains comment markup. Comments live in a review file
next to it (`plan.md.review.json`), which is written when the reviewer
accepts or requests changes. A cancelled review leaves it untouched.

1. **Round 1:** the reviewer comments and requests changes. Each comment
   gets a stable id (`C1`, `C2`, ...).
2. **Between rounds:** the agent revises the plan and writes
   `{"C1": "reply", ...}` to a file.
3. **Round 2:** run `plan-review --replies replies.json plan.md`. The
   reviewer's earlier comments come back, re-attached to the revised text,
   with the agent's replies.
   - **Re-attaching:** a comment is matched by its quote, and the surrounding
     text picks the right copy if the quote appears more than once.
     Re-wrapping or re-indenting doesn't break the match.
   - **Text that's gone:** a comment whose text no longer exists is marked
     as such. It isn't dropped.
4. **Responding:** the reviewer can reply again, or resolve a thread (✓, with
   Undo). Resolved threads disappear from later rounds but stay in the
   review file.

The review file also keeps the feedback durable. An agent that has lost the
conversation context, for example after a long implementation, can re-read it
to find what's still open.

## Using it from an agent

A review can take a while, so don't run it under a short command timeout.
In Claude Code, run it with `run_in_background: true`. The agent is notified
when the process exits and can then read the output.

`skills/plan-review/` is a ready-made agent skill. It tells the agent to use
plan-review whenever it wants you to review a plan, and walks it through the
review rounds. With `plan-review` on your PATH (see above), install it from
this folder:

```sh
mkdir -p ~/.claude/skills
cp -r skills/plan-review ~/.claude/skills/         # every project
# or: cp -r skills/plan-review <project>/.claude/skills/   (one project, shareable via git)
```

To skip the permission prompt each time the agent starts a review, allow the
command in Claude Code's settings (`"permissions": {"allow": ["Bash(plan-review:*)"]}`).

## Reviewing from another machine

When the agent runs on a remote server, open the review over your tailnet or
a tunnel. Using `--host` with a non-loopback address, or using `--public-url`,
turns on remote mode:

- No browser is opened on the server. The link goes to stderr, and the agent
  should pass it on to you.
- Any `Host` header is accepted, because tunnels and tailnets use many
  names. Access is protected by the unguessable token in the link, and
  cross-site requests are still rejected.
- The page may stay disconnected for up to 120 s (`--grace`) before the
  review counts as cancelled, so a dropped Wi-Fi connection or a closed
  laptop lid doesn't end the review.

**Tailnet, plain HTTP over WireGuard.** Listen on the server's tailnet address:

```sh
plan-review --host "$(tailscale ip -4)" --port 8765 plan.md
# link: http://100.x.y.z:8765/?token=...  (add --public-url http://devbox:8765 for a MagicDNS name)
```

**Tailnet with HTTPS via `tailscale serve`.** Keep the server on loopback:

```sh
tailscale serve --bg 8765
plan-review --port 8765 --public-url https://devbox.your-tailnet.ts.net plan.md
```

**Cloudflare Tunnel.** Point the tunnel at a fixed local port:

```sh
cloudflared tunnel --url http://localhost:8765        # quick tunnel; prints https://<name>.trycloudflare.com
plan-review --port 8765 --public-url https://<name>.trycloudflare.com plan.md
```

A named tunnel works the same way: route a hostname to `http://localhost:8765`
and pass that hostname as `--public-url`. If you publish under a path such as
`https://example.com/review`, include the path. The server accepts requests
whether or not the proxy strips it.

On a machine you always use this way, set the defaults once in the shell
profile so the agent's command doesn't change:

```sh
export PLAN_REVIEW_PORT=8765
export PLAN_REVIEW_PUBLIC_URL=https://devbox.your-tailnet.ts.net
```

With a fixed port, only one review can run at a time. A second one fails with
"port 8765 is already in use".

## Using the editor

There's no formatting toolbar: you edit the Markdown directly.

- Click anywhere and type. Insertions show in green and deletions in red
  strikethrough. Click a change to **Revert this change**, or use **Revert
  all edits**. **Show changes** switches between the marked-up view and the
  clean text.
- Markdown renders in place. The line holding the cursor shows its raw syntax
  (`##`, `**`, backticks, table pipes) so you can edit it.
- To comment, select text and click the comment button that appears (or
  ⌘⌥M / Ctrl+Alt+M). With no selection, the comment attaches to the word
  under the cursor. Click highlighted text or a card to focus it.
- Keys: ⌘Z / ⇧⌘Z undo/redo, Tab / ⇧Tab indent list items, ⌘Enter saves a
  comment. Enter continues lists, and Backspace at the start of an item
  removes its bullet. ⌘B / ⌘I / ⌘E wrap the selection in `**`, `*` or
  backticks.
- Click a card to open its thread. Type in **Reply** to answer the agent, or
  click ✓ to resolve the thread (**Undo** appears for a few seconds).
- Click a rendered checkbox to toggle a task.

**Phones and tablets.** Below 720 px wide, the page fills the screen, and
Accept / Request changes move to a bottom bar. Show changes and Revert all
move into the ⋮ menu. Comments open in a sheet docked above the bottom bar,
or above the keyboard while typing. To comment, long-press or double-tap to
select text, then tap **Comment**. The speech-bubble button lists every
comment, and tapping one jumps to it. Tapping a checkbox toggles it without
opening the keyboard.

**Dark mode** follows the system or browser setting.

## How it works

- `../plan-review` is the bash wrapper on PATH; it runs
  `bin/plan-review.js`, the CLI. The CLI reads the file (normalising CRLF and BOM,
  and restoring them on `--write`), starts the server, opens the browser and
  prints the report.
- `lib/server.js` is a small HTTP server, loopback-only by default. A random
  per-session token is required on every API call. Origin is checked to block
  cross-site requests, and in local mode Host is checked to block DNS
  rebinding. The page holds a Server-Sent Events connection. When the tab
  closes, that connection drops, and after the grace period (5 s locally,
  120 s remotely) the review counts as cancelled.
- `public/editor.js` is a `contenteditable` view over a plain Markdown string.
  Every input is intercepted (`beforeinput`/`keydown`) and applied to the
  string, then the view is re-rendered. IME composition is the only exception:
  it is read back when composition ends. Comment anchors are offsets that
  move with each edit.
- `public/diff.js` is a Myers diff (linear-space bisection) with word-level
  cleanup for tracked changes, plus a unified diff for the report. The browser
  and the CLI share it.
- `public/questions.js` validates the questions file and the answers. The
  CLI, the server (which refuses an Accept with missing answers) and the
  page all share it.
- `public/markdown.js` is a line-oriented Markdown analyser. It only
  classifies ranges and never rewrites text, so the output is exactly what
  the reviewer typed.

## Notes and limitations

- After you submit, the tab closes itself with `window.close()`. Browsers
  allow this when the CLI opened the tab. If the browser refuses (for
  example, you opened the URL by hand), the page shows "Review sent" instead.
- Closing the tab while you have edits or comments triggers the browser's
  "Leave site?" prompt.
- Mobile was tested in Chrome's phone emulation (touch, composition, and
  input the page can't intercept). Real-device quirks of iOS Safari and
  Android keyboards may still turn up.
- The Markdown support covers what plans use: headings, paragraphs,
  nested/ordered/task lists, tables, fenced code, quotes, rules, emphasis,
  code spans and links. Hard-wrapped paragraphs display line by line, the
  same as the source.

## Tests

From this folder:

```sh
npm test
```
