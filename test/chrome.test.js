import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { launchChrome } from "./chrome.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

/** A child-process double: no executable is started and no signal is sent. */
function child() {
  const proc = new EventEmitter();
  proc.pid = 12345;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.kill = vi.fn();
  proc.unref = vi.fn();
  proc.stdio = Array.from({ length: 5 }, () => {
    const stream = new EventEmitter();
    stream.write = vi.fn(() => true);
    stream.end = vi.fn();
    stream.destroy = vi.fn();
    stream.unref = vi.fn();
    stream.setEncoding = vi.fn();
    return stream;
  });
  proc.finish = (code = 0, signal = null) => {
    proc.exitCode = code;
    proc.signalCode = signal;
    proc.emit("exit", code, signal);
  };
  proc.reply = (id, result = {}) => proc.stdio[4].emit("data", Buffer.from(JSON.stringify({ id, result }) + "\0"));
  return proc;
}

/** Observe settlement without leaving a rejected promise unhandled. */
function outcome(promise) {
  const state = { status: "pending" };
  promise.then((value) => Object.assign(state, { status: "resolved", value }),
    (error) => Object.assign(state, { status: "rejected", error }));
  return state;
}

describe("Chrome process lifecycle without Chrome", () => {
  let proc;
  let chrome;
  let profile;

  beforeEach(() => {
    vi.useFakeTimers();
    proc = child();
    spawn.mockReset().mockReturnValue(proc);
    chrome = launchChrome("unused-chrome-path");
    profile = spawn.mock.calls[0][1].find((arg) => arg.startsWith("--user-data-dir=")).slice(16);
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(profile, { recursive: true, force: true });
  });

  it("waits for exit after Browser.close, then removes its private profile and timer", async () => {
    const state = outcome(chrome.close());
    expect(JSON.parse(proc.stdio[3].write.mock.calls[0][0].slice(0, -1)).method).toBe("Browser.close");
    proc.reply(1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(state.status).toBe("pending");
    expect(fs.existsSync(profile)).toBe(true);
    proc.finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(state.status).toBe("resolved");
    expect(fs.existsSync(profile)).toBe(false);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts normal exit without a Browser.close reply", async () => {
    const closing = chrome.close();
    proc.finish();
    await closing;
    expect(proc.kill).not.toHaveBeenCalled();
    expect(fs.existsSync(profile)).toBe(false);
  });

  it("does not write Browser.close after a signal exit and reports the signal", async () => {
    const request = outcome(chrome.send("Target.createTarget"));
    proc.stdio[2].emit("data", Buffer.from("startup failure"));
    proc.finish(null, "SIGABRT");
    await vi.advanceTimersByTimeAsync(0);
    const closing = outcome(chrome.close());
    await vi.advanceTimersByTimeAsync(0);
    expect(proc.stdio[3].write).toHaveBeenCalledTimes(1);
    expect(request.error.message).toContain("SIGABRT");
    expect(request.error.message).toContain("startup failure");
    expect(closing.status).toBe("rejected");
    expect(closing.error.message).toContain("SIGABRT");
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it("rejects commands issued after exit instead of writing to a dead pipe", async () => {
    proc.finish();
    const state = outcome(chrome.send("Target.createTarget"));
    await vi.advanceTimersByTimeAsync(0);
    expect(state.status).toBe("rejected");
    expect(proc.stdio[3].write).not.toHaveBeenCalled();
  });

  it.each([false, true])("closes the command pipe after the deadline (reply: %s) without killing", async (reply) => {
    proc.stdio[3].end.mockImplementation(() => proc.finish());
    const state = outcome(chrome.close());
    if (reply) proc.reply(1);
    await vi.advanceTimersByTimeAsync(4999);
    expect(proc.stdio[3].end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(proc.stdio[3].end).toHaveBeenCalledTimes(1);
    expect(state.status).toBe("resolved");
    expect(proc.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a live process and keeps its profile when both exit deadlines pass", async () => {
    const state = outcome(chrome.close());
    await vi.advanceTimersByTimeAsync(10000);
    expect(state.status).toBe("rejected");
    expect(state.error.message).toContain(String(proc.pid));
    expect(state.error.message).toContain(profile);
    expect(fs.existsSync(profile)).toBe(true);
    expect(proc.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["none", "success-before-eof", "success-after-eof", "error-before-eof", "error-after-eof"])(
    "reports the observed Browser.close response on timeout: %s", async (response) => {
      const state = outcome(chrome.close());
      const reply = () => {
        if (response.startsWith("success")) proc.reply(1);
        if (response.startsWith("error")) proc.stdio[4].emit("data",
          JSON.stringify({ id: 1, error: { message: "refused" } }) + "\0");
      };
      if (response.endsWith("before-eof")) reply();
      await vi.advanceTimersByTimeAsync(5000);
      if (response.endsWith("after-eof")) reply();
      await vi.advanceTimersByTimeAsync(5000);
      expect(state.status).toBe("rejected");
      const expected = response === "none" ? "no close response" :
        response.startsWith("success") ? "Browser.close acknowledged" : 'Browser.close: {"message":"refused"}';
      expect(state.error.message).toContain(expected);
      expect(state.error.message).toContain("Chrome did not exit");
      expect(fs.existsSync(profile)).toBe(true);
      expect(proc.kill).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

  it("handles a spawn error without waiting for an exit event", async () => {
    proc.pid = undefined;
    const request = outcome(chrome.send("Target.createTarget"));
    expect(() => proc.emit("error", new Error("spawn ENOENT"))).not.toThrow();
    const closing = outcome(chrome.close());
    await vi.advanceTimersByTimeAsync(0);
    expect(request.status).toBe("rejected");
    expect(closing.status).toBe("rejected");
    expect(closing.error.message).toContain("ENOENT");
    expect(fs.existsSync(profile)).toBe(false);
  });

  it("handles a pipe error, rejects pending commands and still waits for process exit", async () => {
    const request = outcome(chrome.send("Target.createTarget"));
    expect(() => proc.stdio[3].emit("error", new Error("EPIPE"))).not.toThrow();
    const closing = outcome(chrome.close());
    proc.finish(23);
    await vi.advanceTimersByTimeAsync(0);
    expect(request.status).toBe("rejected");
    expect(request.error.message).toContain("EPIPE");
    expect(closing.status).toBe("rejected");
    expect(closing.error.message).toContain("code=23");
    expect(proc.kill).not.toHaveBeenCalled();
  });

  it("shares concurrent close calls and sends no new commands while closing", async () => {
    const first = chrome.close();
    const second = chrome.close();
    const request = outcome(chrome.send("Target.createTarget"));
    proc.finish();
    await Promise.all([first, second]);
    expect(proc.stdio[3].write).toHaveBeenCalledTimes(1);
    expect(request.status).toBe("rejected");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps protocol responses, errors and session events distinct", async () => {
    const handler = vi.fn();
    chrome.on("Page.loadEventFired", handler);
    const first = chrome.send("Target.createTarget", { url: "about:blank" });
    const second = outcome(chrome.send("Runtime.evaluate", {}, "session"));
    const encoded = JSON.stringify({ id: 2, error: { message: "bad expression" } }) + "\0" +
      JSON.stringify({ method: "Page.loadEventFired", params: { timestamp: 1 }, sessionId: "session" }) + "\0";
    proc.stdio[4].emit("data", encoded.slice(0, 12));
    proc.stdio[4].emit("data", encoded.slice(12));
    proc.reply(1, { targetId: "target" });
    await expect(first).resolves.toEqual({ targetId: "target" });
    expect(second.error.message).toContain("Runtime.evaluate");
    expect(handler).toHaveBeenCalledWith({ timestamp: 1 }, "session");
    expect(JSON.parse(proc.stdio[3].write.mock.calls[1][0].slice(0, -1)).sessionId).toBe("session");
    proc.finish();
    await chrome.close();
  });

  it("rejects pending commands on malformed protocol input", async () => {
    const request = outcome(chrome.send("Target.createTarget"));
    expect(() => proc.stdio[4].emit("data", "invalid-json\0")).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(request.status).toBe("rejected");
    proc.finish();
    await chrome.close();
  });

  it("handles synchronous write failure without leaving the request pending", async () => {
    proc.stdio[3].write.mockImplementation(() => { throw new Error("write failed"); });
    await expect(chrome.send("Target.createTarget")).rejects.toThrow("write failed");
    proc.finish();
    await chrome.close();
  });
});

describe("Chrome helper with a real Node child, never Chrome", () => {
  it.each([["exit-without-reply", 0], ["exit-on-eof", 0], ["startup-failure", 0], ["startup-failure", 100]])(
    "observes %s with a %i ms parent delay and reaps the child", async (mode, delay) => {
    const actual = await vi.importActual("node:child_process");
    let proc;
    let profile;
    spawn.mockImplementation((_executable, args, options) => {
      profile = args.find((arg) => arg.startsWith("--user-data-dir=")).slice(16);
      proc = actual.spawn(process.execPath, [fileURLToPath(new URL("./fixtures/devtools-process.cjs", import.meta.url)), mode], options);
      return proc;
    });
    const chrome = launchChrome("unused-chrome-path");
    const kill = vi.spyOn(proc, "kill");
    try {
      if (mode === "startup-failure") {
        if (delay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
        await expect(chrome.send("Target.createTarget")).rejects.toBeInstanceOf(Error);
        await expect(chrome.close()).rejects.toThrow(/code=23[\s\S]*fixture startup failure/);
      } else {
        await expect(chrome.send("Target.createTarget")).resolves.toEqual({ ready: true });
        await chrome.close();
      }
      expect(proc.exitCode).toBe(mode === "startup-failure" ? 23 : 0);
      expect(proc.signalCode).toBe(null);
      expect(kill).not.toHaveBeenCalled();
      expect(fs.existsSync(profile)).toBe(false);
    } finally {
      await chrome.close().catch(() => {});
    }
  }, 20000);
});
