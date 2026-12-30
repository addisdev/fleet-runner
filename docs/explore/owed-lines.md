# What pull requests owe a real phone

A pull request that was not tried on a phone can say so, in its description:

```text
Device: owed — open the map at the largest text and check the buttons do not overlap
```

At night `collector/scripts/owed-lines.ts` finds these lines, has the explorer
try each one on a real phone, and writes the answers in one comment on the pull
request. An em dash, an en dash or a hyphen will do, and there can be several
lines. Say what to try and what should be there, in one sentence of 300
characters or fewer. A line inside an HTML comment or a code block is not read,
so a pull request template can explain it.

## What happens to a line

1. **It is read** when the pull request has merged into the app's branch and its
   author is one the config lists. Lines by anyone else are left alone.
2. **It waits for a build.** The newest build of the app in the lab must be made
   from a commit that has the merge in its history. The commit is read from the
   build's label (`develop-ba259e5033`, `b227fb9-phone-first-run`) and compared
   on GitHub; a build that has the pull request's own last commit counts too. A
   label that names no commit leaves the line waiting. Where builds are named
   after the last commit to the app's folder, a pull request that changed nothing
   in that folder waits for the next one that does.
3. **It is tried**, six lines a night at most, oldest pull request first: one
   `explore` job per app, on the phone the config names, pinned to that build.
   Its words become the goal of a [mission card](missions.md) and nothing else.
   The card refuses to send, share, post, buy, delete an account, sign in or up,
   join or invite, whatever the line says. The app's data on the phone is
   cleared first, as for every mission. A line that says "largest text" or "dark
   mode" is tried with the phone set that way; the explorer cannot leave the app
   to change a setting.
4. **It is answered**, on the pull request and in the ledger.

## How an answer is decided

**An answer counts only when a picture shows it.** The model that drives the
phone cannot pass a line on its own word. Its FAILS is needed for "does not
work", because it is the one that walked to where the thing should be, but the
screen has to say so too.

| Answer | Needs all of |
|---|---|
| Works | The explorer answered WORKS, or the judge, given the walk and the final screen, says the goal was reached, and the judge names nothing the app did wrong. The explorer did not report a failure and nothing crashed. The final screen then bears out every part of the line, as below |
| Does not work | The explorer answered FAILS, and a part of the line has its opposite on the final screen, there and again on a replay from a clean install. The judge, given the final screenshot alone, says the picture shows it |
| Could not be tried | Everything else |

For both, the line is taken apart into statements before the judge sees the picture ("Basemap has three choices", "Satellite is a choice"), and each is asked as a choice between it and its opposite, once in each order. A part counts only when it is chosen both times. Asked the plain question with the picture in view, the judge changed the line to fit: it passed "Muted, Outdoors and Satellite" on a page with two of them. The judge also gets what the phone itself lists on that screen, with which switch, choice or tab is on (`end_screen` in the run's trajectory), and a number in the line has to be in that list. A name in the line that the list lacks, on a screen that has another of the line's names, is missing. A run from an executor that did not keep the list cannot answer a line with a number in it.

"Could not be tried" leaves the line owed. It covers a run that got stuck, was
cut off or crashed, a job that was skipped, a picture that was not kept or does
not show the result, and a line that needs an account, a purchase, a ride or a
place. A line that needs one of those four is left to a person at once. The
others are tried on up to three nights.

A phone turns a build down when it already has a copy signed with another key,
such as one from Google Play. The answer says so and the night ends red, since
it will happen again: give the lab's build a package name of its own.

A line that is still waiting for a build, or for its turn, has no answer, and a
pull request where no line has one gets no comment.

## Setting it up

Copy `collector/deploy/explore/owed-lines.example.json` to the host, outside the
checkout, and fill it in. It names phones and private repositories, so it is
never committed.

| Field | |
|---|---|
| `lab_url` | Where people open the lab. Pictures are linked under it on private repositories. On a public one the comment gives only the picture's hash, so the lab's address is not published |
| `device` | `id`, `name` (as the comment calls it), `platform`, `reservation` (the label of a [reserved](../concepts.md) phone) and `executor`. An app can have its own `device`, which overrides these |
| `max_lines` · `max_tries` · `first_run_days` | 6 (the most it can be) · 3 · 3 |
| `steps` · `minutes_per_line` | 25 · 14 |
| `model` · `judge` | As in [the job spec](job.md#models) |
| `apps[].key` · `name` · `app_id` | The app. The job runs under the key `owed-<key>`, because a check that [verdicts switched off](findings.md) for the app would leave nothing to judge with |
| `apps[].repo` · `base` · `authors` | Whose merged pull requests count, and into which branch |
| `apps[].artifact` | The app name its debug or development build is uploaded under. A store build may refuse to open when the lab installs it |
| `apps[].setup_flow` | A Maestro flow run first, from the executor's flows directory |
| `apps[].about` | A short note for the explorer about the test build, such as a button only that build has. At most 300 characters |
| `apps[].block` · `launch_args` | Added to every card. The built-in block list cannot be shortened |

The executor must run on the same host, because it reads the cards from disk,
and must be from a version that uploads each mission's final picture. From an
older one every line comes back "could not be tried: no picture was kept".

GitHub is reached through `gh` with the login the host already has. It needs to
read pull requests and write comments. The script never sees the token.

```bash
npx tsx scripts/owed-lines.ts --config ~/owed-lines.json --dry-run
```

| Flag | |
|---|---|
| `--dry-run` | Reads GitHub and the lab, prints what it would queue and post, and does and saves nothing |
| `--no-post` | Does the night but only prints the comments. The next run without it posts them |
| `--ledger` | Prints every line with its answer, reason, build and picture, and the totals |
| `--warm` · `--release` · `--until` · `--max-minutes` | As for [`explore-night.ts`](job.md#short-nights-and-skips). The model is warmed only when there is a line to try |

`collector/deploy/explore/night/fleet-owed-lines.json` is a manifest for a night
queue. The state is in `~/.fleet/owed-lines/state.json` (`OWED_STATE_DIR` moves
it). Deleting it makes the next run try the last few days again, though it still
finds and edits its own comments.

GitHub's rate limit, a phone that is away and a model that will not load are not
failures: the lines stay owed and the exit code is 0. It is 1 when something
needs looking at, such as a comment that could not be written.
