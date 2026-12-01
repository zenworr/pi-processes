import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const tailSize = 16_384;
const idSchema = Type.String({ minLength: 1 });
const statusSchema = Type.Union([Type.Literal("running"), Type.Literal("exited"), Type.Literal("failed")]);
const readSchema = Type.Object({
  id: idSchema, status: statusSchema, output: Type.String(), cursor: Type.Integer(),
  dropped: Type.Integer(), exitCode: Type.Union([Type.Integer(), Type.Null()]),
  signal: Type.Union([Type.String(), Type.Null()]), error: Type.Optional(Type.String()),
});

interface Job {
  child: ChildProcess;
  status: "running" | "exited" | "failed";
  tail: string;
  end: number;
  exitCode: number | null;
  signal: string | null;
  error?: string;
}

function result<T extends object>(data: T) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], details: {}, structuredContent: data };
}

// The detached Bash process leads a new POSIX process group. Its pipeline and
// other non-daemonized descendants receive the same signal.
function killGroup(child: ChildProcess) {
  if (!child.pid) return;
  try { process.kill(-child.pid, "SIGKILL"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH")
      return `Could not signal process group: ${(error as Error).message}`;
  }
}

export default function processes(pi: ExtensionAPI) {
  const jobs = new Map<string, Job>();
  const finished: string[] = [];

  function get(id: string) {
    const job = jobs.get(id);
    if (!job) throw new Error("Unknown or expired process handle");
    return job;
  }

  function reset() {
    for (const { child } of jobs.values()) {
      if (child.exitCode === null && child.signalCode === null) {
        const error = killGroup(child);
        if (error) console.warn(error);
      }
    }
    jobs.clear();
    finished.length = 0;
  }
  pi.on("session_shutdown", reset);
  pi.on("session_tree", reset);
  pi.on("cache_warming_decision", () => {
    for (const { child, status } of jobs.values()) {
      if (status === "running" && child.pid && child.exitCode === null && child.signalCode === null)
        return { action: "warm" };
    }
  });

  pi.registerTool({
    name: "process_start", label: "Start background process",
    description: "Start Bash once in this session's working directory. Return a handle immediately. No terminal or stdin. No automatic wake.",
    promptSnippet: "Start a shell command once in the background",
    promptGuidelines: ["Use process_start for a shell command that should keep running while you do other work. To wake on completion with watch, watch process_read, not process_start."],
    parameters: Type.Object({ command: Type.String({ minLength: 1 }) }),
    outputSchema: Type.Object({ id: idSchema }),
    async execute(_call, { command }, signal, _update, ctx) {
      signal?.throwIfAborted();
      if (process.platform === "win32") throw new Error("process_start requires POSIX process groups and Bash");
      const id = randomUUID();
      const child = spawn("bash", ["-c", command], { cwd: ctx.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const job: Job = { child, status: "running", tail: "", end: 0, exitCode: null, signal: null };
      jobs.set(id, job);
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8").on("data", (chunk: string) => {
          job.end += chunk.length;
          job.tail += chunk;
          // Trim in blocks rather than copying the whole tail with every write.
          if (job.tail.length > tailSize * 2) job.tail = job.tail.slice(-tailSize);
        });
      }
      let drain: NodeJS.Timeout | undefined;
      child.once("error", (e) => { job.error = e.message; });
      child.once("exit", () => {
        job.error ??= killGroup(child);
        // A descendant outside the group can keep inherited pipes open after Bash exits.
        drain = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 500).unref();
      });
      child.once("close", (code, sig) => {
        clearTimeout(drain);
        job.status = job.error ? "failed" : "exited";
        job.exitCode = code;
        job.signal = sig;
        if (!jobs.has(id)) return;
        finished.push(id);
        if (finished.length > 32) jobs.delete(finished.shift()!);
      });
      return result({ id });
    },
  });

  pi.registerTool({
    name: "process_read", label: "Read background process",
    description: "Read status, exit code or signal, and merged stdout/stderr. Pass the previous cursor for new output. dropped counts characters no longer available.",
    promptSnippet: "Read process status and output since a cursor",
    parameters: Type.Object({ id: idSchema, cursor: Type.Optional(Type.Integer({ minimum: 0 })) }),
    outputSchema: readSchema,
    async execute(_call, { id, cursor = 0 }) {
      const job = get(id);
      if (cursor > job.end) throw new Error("Cursor is past the end of this process's output");
      let start = Math.max(cursor, job.end - tailSize);
      const first = job.tail.charCodeAt(start - (job.end - job.tail.length));
      if (first >= 0xdc00 && first <= 0xdfff) start++;
      return result({ id, status: job.status, output: job.tail.slice(start - (job.end - job.tail.length)),
        cursor: job.end, dropped: start - cursor, exitCode: job.exitCode, signal: job.signal,
        ...(job.error ? { error: job.error } : {}) });
    },
  });

  pi.registerTool({
    name: "process_cancel", label: "Cancel background process",
    description: "Send SIGKILL to a running process group. Read the handle for the final signal and output.",
    promptSnippet: "Cancel a background process and its process group",
    parameters: Type.Object({ id: idSchema }),
    outputSchema: Type.Object({ id: idSchema, requested: Type.Boolean() }),
    async execute(_call, { id }) {
      const { child, status } = get(id);
      if (status !== "running" || child.exitCode !== null || child.signalCode !== null)
        return result({ id, requested: false });
      const error = killGroup(child);
      if (error) throw new Error(error);
      return result({ id, requested: true });
    },
  });
}
