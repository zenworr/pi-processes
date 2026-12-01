# pi-processes

Run a shell command once and get its result later. For example, start a test suite, review a diff, then read the exit code and the last lines of output. Requires Pi 1.7, Bash, and POSIX process groups (Linux or macOS).

```sh
pi install git:github.com/zenworr/pi-processes@main
```

| Tool | Result |
|---|---|
| `process_start({command})` | Starts Bash in the session’s working directory and returns `{id}`. There is no terminal or stdin. |
| `process_read({id, cursor?})` | Returns `{id, status, output, cursor, dropped, exitCode, signal}`. Status is `running`, `exited`, or `failed` (launch or cleanup error; see `error`). A nonzero exit code is a normal process result. |
| `process_cancel({id})` | Requests an immediate kill of the process group. Read the handle for the final signal and output. Cancellation cannot undo completed work. |

Output combines stdout and stderr in the order received. Reads do not consume data. Pass the last cursor for only new output. Each handle keeps the latest 16,384 UTF-16 code units; `dropped` counts units before the returned text that are no longer available from the requested cursor. Redirect to a file if you need a complete log.

### Wait without polling the model

The extension does not send notifications on its own. If [pi-watch](https://github.com/zenworr/pi-watch) is installed, combine the two tools in Code Mode:

```js
const { id } = await tools.process_start({ command: "npm test" });
const watch = await tools.watch({
  tool: "process_read",
  args: { id },
  filter: 'select(.status != "running") | {status,exitCode,signal,error,tail:(.output[-1000:])}',
  intervalSeconds: 5,
});
return { process: id, watch };
```

Watch the **read**, not the start. In a long test run, read at any time without affecting the watch.

### Lifetime

- Handles belong to the current session and branch. Reload, normal session shutdown, or tree navigation kills running process groups and clears the handles. The newest 32 finished handles remain readable until then. Handle IDs are not reused after a reload.
- Bash and its ordinary descendants form one group. When Bash exits, the extension kills remaining members of that group. Do not daemonize, use `setsid`, or move children to a different process group. They leave the handle’s control. This is not a service manager. After Bash exits, output pipes get up to half a second to drain. A Pi crash or forced kill can leave processes running. SDK hosts must emit `session_shutdown` before disposing the session; bare `AgentSession.dispose()` does not run cleanup.
- While at least one command is running, the extension requests a refresh at Pi’s next cache-warming decision. Once the last one ends, Pi decides normally. Refreshes can use quota. This does not start a stopped warmer, turn on disabled warming, or extend Pi’s idle limit.

Run `npm install` and `npm test` to test locally. MIT license.
