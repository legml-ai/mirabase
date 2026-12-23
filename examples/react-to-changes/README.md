# React when another agent changes a file

A writer updates `/drafts/plan.md`. A reviewer waits for that and answers each new version in `/reviews/plan.md`. The
two run in separate processes, each with its own key, and never talk to each other: all they have in common is a
Mirabase Space. The reviewer applies a fixed rule, so you need no model and no model key.

[review.ts](review.ts) is the part to take with you: it follows the change feed, skips its own writes, and picks up
where it left off after a restart.

## Run on a local starter

Use Node 24, pnpm and a [starter](../../docs/self-hosting.md#starter). From the repository root, install the examples
once and start the engine:

```sh
pnpm install --frozen-lockfile
node examples/scripts/setup.mjs
docker compose -f compose.quickstart.yml up -d --wait
```

Then run the example. The parentheses keep the owner's key out of your shell:

```sh
(
  eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
  pnpm -C examples/react-to-changes start
)
```

```text
reviewer (process 2978659)  watching /drafts/plan.md
writer   (process 2978660)  wrote ver_cd549f73fb636a76: Ship the Quokka release.
reviewer (process 2978659)  answered ver_cd549f73fb636a76: Still missing: Owner, Date, Rollback.
writer   (process 2978727)  wrote ver_c529c64eda83da19: Owner: Ada
reviewer (process 2978659)  answered ver_c529c64eda83da19: Still missing: Date, Rollback.
reviewer (process 2978659)  stopped
writer   (process 2978763)  wrote ver_daf8dccc7157d48b: Date: Monday
reviewer (process 2978777)  watching /drafts/plan.md
reviewer (process 2978777)  answered ver_daf8dccc7157d48b: Still missing: Rollback.
writer   (process 2978788)  wrote ver_429858b321adc574: Rollback: put version 1.4 back
reviewer (process 2978777)  answered ver_429858b321adc574: Ready to go.
reviewer (process 2978777)  stopped
```

`Date: Monday` was written while no reviewer was running. The next one answered it as soon as it started.
The command ends by printing the last review.

Each run makes a new Space and two new agents. Their keys work only in that Space and expire after a day. They are in
`.state/agents.json`, which only you can read and Git ignores. The Space stays, so you can look at the files and their
versions.

## Try it in two terminals

After the first run, the two agents have their own keys and need nothing from your shell. In one terminal, start the
reviewer:

```sh
pnpm -C examples/react-to-changes reviewer
```

In another, add a line to the plan as the writer:

```sh
pnpm -C examples/react-to-changes writer "Budget: two days"
```

Stop the reviewer with Ctrl-C, add a line or two, and start it again: it answers each version it missed, once.

## How it works

- **Waiting, not polling.** `mb.changes.watch()` holds a request open until something changes, and reconnects by itself.
- **Its own writes.** `excludeActor: "me"` leaves out changes made with the reviewer's identity. This is why each agent
  has a key of its own: with one key for both, the writer's changes would be left out too.
- **A restart.** The reviewer saves its cursor, its place in the change feed, in `.state/cursor` and starts from there.
- **Once per version.** After a crash the feed can repeat a change. Each review records the version it answers in the
  same write, so the reviewer can tell that it already answered.
- **A cursor that is too old.** Mirabase keeps changes for 90 days. After that the feed answers `410 cursor_expired`, and
  the reviewer reads the current files and goes on from there. It answers the plan as it is now, not the versions in
  between.

Run one reviewer at a time. Two of them can both answer the same version.

## Files

| File | What it does |
| --- | --- |
| [review.ts](review.ts) | The reviewer: follows the feed, answers, saves its cursor. Replace `opinion` with your own check or model |
| [reviewer.ts](reviewer.ts) | Runs it until you stop it |
| [writer.ts](writer.ts) | Adds one line to the plan and exits |
| [agents.ts](agents.ts) | Makes the Space and gives each agent its own key |
| [start.ts](start.ts) | Plays the story above |

## Check offline

The tests run the real SDK and the real reviewer over a Space kept in memory. They need no engine and no key:

```sh
pnpm -C examples/react-to-changes typecheck
pnpm -C examples/react-to-changes test
```
