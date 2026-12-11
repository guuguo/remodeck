import { spawnCrossPlatform, killProcessTreeCrossPlatform } from "./platform.mjs";
import { middleTruncate, redactDynamicSecretsText } from "./secret-redactor.mjs";

// The opt-in grants the host user's command permissions; cwd is a working directory, not a sandbox.
export function runMcpCommand({ command, args = [], cwd, timeoutMs = 15000 }, { env = process.env } = {}) {
  if (typeof command !== "string" || !command.trim() || command.length > 4096 || command.includes("\0")) throw new Error("请提供有效的可执行程序 command。");
  if (!Array.isArray(args) || args.length > 200 || args.some((arg) => typeof arg !== "string" || arg.includes("\0")) || args.join("").length > 32768) throw new Error("命令参数 args 必须是有效的字符串数组。");
  const timeout = Math.max(100, Math.min(30000, Number(timeoutMs) || 15000));
  return new Promise((resolveCommand, reject) => {
    const child = spawnCrossPlatform(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    let stdout = "", stderr = "", bytes = 0, timedOut = false, truncated = false;
    const stop = () => {
      if (process.platform === "win32") killProcessTreeCrossPlatform(child);
      else { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ } }
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
    const collect = (stream, target) => {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 128 * 1024) { truncated = true; stop(); return; }
        if (target === "stdout") stdout += chunk;
        else stderr += chunk;
      });
    };
    collect(child.stdout, "stdout"); collect(child.stderr, "stderr");
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (exitCode, signal) => {
      clearTimeout(timer);
      const clean = (text) => middleTruncate(redactDynamicSecretsText(text, { redactPasswords: true }), 12000);
      resolveCommand({ exitCode, signal, timedOut, truncated, stdout: clean(stdout), stderr: clean(stderr) });
    });
  });
}
