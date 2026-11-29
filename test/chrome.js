import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Start headless Chrome on a DevTools pipe; returns `send(method, params, sessionId)`, `on(method, handler)` and `close()`. */
export function launchChrome(chromePath) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "xtobsky-chrome-"));
  let proc;
  try {
    proc = spawn(chromePath, ["--headless=new", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check",
      "--allow-file-access-from-files", `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"] });
  } catch (error) {
    fs.rmSync(profile, { recursive: true, force: true });
    throw error;
  }
  let stderr = "";
  proc.stdio[2].on("data", (chunk) => { stderr = (stderr + chunk).slice(-2000); });
  let nextId = 0;
  let buf = "";
  let terminal;
  let transportError;
  let closing;
  const pending = new Map();
  const handlers = new Map();
  let resolveExit;
  const exited = new Promise((resolve) => { resolveExit = resolve; });

  /** Include both exit status fields and the captured stderr in failures. */
  const exitError = () => new Error(`Chrome exited (code=${terminal.code}, signal=${terminal.signal})` +
    `${terminal.error ? `: ${terminal.error.message}` : ""}; pid=${proc.pid}; profile=${profile}: ${stderr}`);
  /** Reject every unanswered command when the process or transport ends. */
  const rejectPending = (error) => {
    for (const waiter of pending.values()) waiter.reject(new Error(`${waiter.method}: ${error.message}`));
    pending.clear();
  };
  /** Record process termination before rejecting commands or resolving exit waits. */
  const finish = (code, signal, error) => {
    if (terminal) return;
    terminal = { code, signal, error };
    rejectPending(exitError());
    resolveExit(true);
  };
  proc.once("exit", (code, signal) => finish(code, signal));
  proc.on("error", (error) => {
    if (!proc.pid) finish(null, null, error);
    else failTransport(error);
  });
  /** Stop accepting commands after a pipe failure; process exit is still observed separately. */
  const failTransport = (error) => {
    transportError ||= error;
    rejectPending(transportError);
  };
  for (const stream of proc.stdio.slice(2)) stream.on("error", failTransport);
  proc.stdio[4].on("end", () => failTransport(new Error("Chrome DevTools pipe ended")));
  proc.stdio[4].setEncoding("utf8");
  proc.stdio[4].on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\0")) >= 0) {
      let msg;
      try {
        msg = JSON.parse(buf.slice(0, i));
      } catch (error) {
        failTransport(error);
        return;
      }
      buf = buf.slice(i + 1);
      if (msg.method) handlers.get(msg.method)?.(msg.params, msg.sessionId);
      const waiter = pending.get(msg.id);
      if (!waiter) continue;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(`${waiter.method}: ${JSON.stringify(msg.error)}`));
      else waiter.resolve(msg.result);
    }
  });
  /** Send a command only while the process and pipe are available. */
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    if (terminal) return reject(exitError());
    if (closing) return reject(new Error("Chrome is closing"));
    if (transportError) return reject(transportError);
    const id = ++nextId;
    pending.set(id, { resolve, reject, method });
    try {
      proc.stdio[3].write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0",
        (error) => { if (error) failTransport(error); });
    } catch (error) {
      failTransport(error);
    }
  });

  /** Wait at most five seconds for process exit, cancelling the timer on early exit. */
  const waitForExit = async () => {
    if (terminal) return true;
    let timer;
    try {
      return await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 5000, false); })]);
    } finally {
      clearTimeout(timer);
    }
  };
  /** Request graceful shutdown; pipe EOF is the fallback, never a termination signal. */
  const shutdown = async () => {
    let closeResponse = "no close response";
    if (!terminal) void send("Browser.close").then(
      () => { closeResponse = "Browser.close acknowledged"; },
      (error) => { closeResponse = error.message; });
    if (!(await waitForExit())) {
      proc.stdio[3].end();
      if (!(await waitForExit())) {
        const error = new Error(`Chrome did not exit after Browser.close and pipe EOF; no signal sent; ` +
          `pid=${proc.pid}; profile retained at ${profile}; ${closeResponse}; ${stderr}`);
        rejectPending(error);
        // Leave the process and profile available for inspection without keeping the test runner alive.
        proc.unref();
        for (const stream of proc.stdio.slice(2)) stream.unref?.();
        throw error;
      }
    }
    for (const stream of proc.stdio.slice(2)) stream.destroy();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
    if (terminal.error || terminal.code !== 0 || terminal.signal) throw exitError();
  };
  /** Share one shutdown across concurrent or repeated cleanup calls. */
  const close = () => (closing ||= shutdown());
  /** Call `handler(params, sessionId)` on each DevTools event named `method`. */
  const on = (method, handler) => handlers.set(method, handler);
  return { send, close, on };
}
