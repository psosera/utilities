---
name: plan-review
description: Get the user's review of a plan through plan-review, a Google Docs-style browser reviewer where they edit the Markdown directly, leave inline comments, and click Accept or Request changes; the decision, edits and comments come back to you on stdout. Use this whenever you are about to ask the user to look over, approve, sign off on, or give feedback on a plan before you act on it (implementation plans, refactors, migrations, design proposals, rollout plans, multi-step task breakdowns), instead of pasting the plan into chat and asking "does this look good?". Also use it to resubmit a revised plan after the user requested changes, and to recover their outstanding comments later. Requires the `plan-review` command on PATH.
compatibility: Requires the plan-review CLI on PATH (Node.js 18+) and a browser the user can reach.
---

# Reviewing plans with plan-review

When a plan needs the user's sign-off, hand it to `plan-review` instead of
pasting it into chat. A chat reply can only describe changes in prose. In
plan-review the user edits the plan in place, which you receive as a diff,
and comments right next to the text they mean. You get back an
unambiguous decision (exit code), the edited plan, and every comment printed
under the line it refers to. Comments persist between rounds, so nothing the
user asked for gets lost while you revise, or later during implementation.

## When to use it

Use it whenever you would otherwise stop and ask "here's my plan, does this
look right?": before a multi-step implementation, a refactor or migration, a
design decision with alternatives, or anything risky or hard to undo. A plan
is worth reviewing when the user's input could change what you build.

Don't use it for:
- quick yes/no confirmations or single clarifying questions; just ask in chat.
- tiny tasks where writing a plan document would be overkill.
- cases where the user asked to see the plan in chat. Respect that.
- read-only planning modes where you can't run commands. Use that mode's own
  approval step there.

## 1. Write the plan

Write the plan as a Markdown file and keep the **same path for every round**.
The comment history is stored next to it (`<plan>.md.review.json`) and found by
that path.

- If the user or project has a place for plans, use it. Otherwise put it
  outside the repository, e.g. `${TMPDIR:-/tmp}/plans/<project>-<topic>.md`,
  so neither the plan nor its review file ends up in a commit.
- Make it easy to review: a short goal/context section, numbered steps, files
  or components affected, risks, and an **Open questions** section for the
  decisions you want the user to make. The user can answer those inline with
  comments.
- Write it so it stands on its own. The user reads it in the browser, not
  next to your chat messages.

## 2. Start the review

```sh
plan-review --format text --write <plan.md>
```

- `--format text` gives you a report designed for reading: status, a diff
  of the user's edits, and the plan with each comment printed beneath its
  line.
- `--write` saves the user's edits back into the plan file, so the file is
  always the current version.

The command waits until the user decides, which can take many minutes. **Run
it in the background** (in Claude Code: the Bash tool with
`run_in_background: true`) and wait for it to finish. Don't poll it every few
seconds, and don't start the work the plan describes in the meantime. If your
environment can't run background commands, run it in the foreground with a
long command timeout and pass a matching `--timeout <seconds>` so plan-review
gives up first.

Its first stderr lines include `plan-review: open <url>`. Read that line and
tell the user the review is ready. Give the link, plus a sentence or two on
what the plan covers and what you most want their input on. Don't repeat the
plan itself in chat; they'll read it in the browser.

### Local or remote?

On the user's own machine, a browser tab opens by itself. If this session runs
on a remote server (`SSH_CONNECTION` is set, or it's a cloud or container
environment), the user's browser can't reach `127.0.0.1` there:

- If `PLAN_REVIEW_PUBLIC_URL` or `PLAN_REVIEW_HOST` is set, plan-review is
  already configured and prints a link that works. Just pass it on.
- Otherwise ask the user once how they reach this machine, then use the
  matching flags and reuse them for every review in the session:
  - **Tailnet:** `--host "$(tailscale ip -4)" --port 8765`, or add
    `--public-url http://<machine-name>:8765` for a MagicDNS name.
  - **Tunnel or reverse proxy** pointing at `localhost:8765`:
    `--port 8765 --public-url https://<their-hostname>`.
  - **SSH port forwarding** (`ssh -L 8765:localhost:8765 …` on their side):
    `--port 8765`, and the printed `localhost` link works as-is.

In remote mode the reviewer gets a 120-second grace period, so a brief
network drop doesn't cancel the review. With a fixed port, only one review
can run at a time.

## 3. Act on the result

| Exit | Status | What to do |
|------|--------|------------|
| 0 | `accepted` | Implement the plan **as it is in the file now**, including the user's edits. Treat open comments as instructions to follow while implementing. |
| 2 | `changes_requested` | Revise and review again (step 4). |
| 3 | `cancelled` | The user closed the tab, or it timed out or was interrupted. Don't proceed. Ask the user how they'd like to continue. The report still shows any edits and comments they made. |
| 1 | error | Read the message (bad path, port in use, …), fix it, and retry. |

Reading the report:
- The user's **edits are authoritative**. They changed the plan on purpose,
  so build on their version and don't quietly revert it.
- Under **PLAN WITH COMMENTS**, each comment appears below the line it is
  about, as `>>> [C1] on "quoted text"` followed by the conversation so far.
  Line numbers and `>>>` lines are annotations; never copy them into the plan.
- **MESSAGE FROM REVIEWER** is an overall note, sent when they request changes.

## 4. Revise and resubmit

1. Revise the plan file in place. It already contains the user's edits.
2. Address every comment marked **(needs your response)**: change the plan,
   or decide not to and be ready to say why.
3. Write a fresh replies file with one short answer per comment: what you
   changed, or why you didn't. Use the comment ids from the report:

   ```json
   {"C1": "Kept Redis: memcached has no atomic token buckets. Noted this under Approach.",
    "C2": "Switched the tests to sinon fake timers."}
   ```

4. Review again with the **same plan path**, passing the replies:

   ```sh
   plan-review --format text --write --replies <replies.json> <plan.md>
   ```

   The user sees their earlier comments re-attached to the revised text,
   with your replies underneath. They can reply again, or resolve a thread
   once it's handled. Resolved threads don't come back.

Repeat until the plan is accepted. Only reply to the comments that currently
need a response. A comment whose text you removed shows up as being on
"deleted text", which is fine as long as your reply explains where it went.

## Later: recovering the feedback

The review file (`<plan>.md.review.json`) is the durable record of what the
user asked for. If you lose track during a long implementation, for example
after the conversation was summarized, re-read the plan file and the open
threads in the review file before continuing. When you finish, briefly tell
the user how you handled any open comments.

## Troubleshooting

- **`plan-review: command not found`:** it isn't on PATH. Tell the user (the
  `plan-review` wrapper script needs to be in a directory on PATH, or
  symlinked into one), and meanwhile present the plan in chat as a fallback.
- **`Node.js 18.3 or newer is required`:** the wrapper couldn't find a recent
  enough `node`. Tell the user. `PLAN_REVIEW_NODE` can point it at a specific
  binary.
- **The browser didn't open (local):** the link is in the output; give it to
  the user.
- **`port … is already in use`:** another review is running on that port.
  Wait for it to finish, or pick another port and tell the user.
- **The user can't open the link (remote):** revisit "Local or remote?"
  above. The machine name, port or tunnel is probably wrong.
