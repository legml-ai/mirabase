// Agent 2, the reviewer: stays up and answers each new version of the plan. Stop it with Ctrl-C, start it again any time.
import { CURSOR_FILE, clientOf, say } from "./agents.ts";
import { review } from "./review.ts";

const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());

await review(await clientOf("reviewer"), CURSOR_FILE, { signal: stop.signal, log: (line) => say("reviewer", line) });
say("reviewer", "stopped");
