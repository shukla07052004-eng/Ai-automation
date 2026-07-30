import { resolve } from "path";
import { appendFileSync, existsSync, mkdirSync } from "fs";

const LEVELS = { debug: 0, info: 1, warning: 2, error: 3 };

export function createLogger(logsDir, verbose = false) {
  if (!existsSync(logsDir)) mkdirSync(logsDir, { recursive: true });
  const logFile = resolve(logsDir, `automation_${new Date().toISOString().split("T")[0]}.log`);
  const minLevel = verbose ? 0 : 1;

  function log(level, message) {
    if (LEVELS[level] < minLevel) return;
    const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}`;
    console.log(line);
    try { appendFileSync(logFile, line + "\n"); } catch {}
  }

  return {
    debug: (msg) => log("debug", msg),
    info: (msg) => log("info", msg),
    warning: (msg) => log("warning", msg),
    error: (msg) => log("error", msg),
  };
}
