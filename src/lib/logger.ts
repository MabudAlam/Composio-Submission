import { appendFileSync, writeFileSync } from "fs";
import { DEBUG_LOG_PATH } from "../constants";

let logPrimed = false;

export type LogLevelTag = "INFO" | "WARN" | "ERROR" | "DEBUG" | "TRACE";

export type StructuredLogSink = {
  info: (phase: string, message: string, data?: unknown) => void;
  warn: (phase: string, message: string, data?: unknown) => void;
  error: (phase: string, message: string, data?: unknown) => void;
  debug: (phase: string, message: string, data?: unknown) => void;
  trace: (phase: string, message: string, data?: unknown, durationMs?: number) => void;
};

export function primeLogFile(): void {
  if (logPrimed) return;
  writeFileSync(
    DEBUG_LOG_PATH,
    `=== Endpoint Validator Debug Log ===\n${new Date().toISOString()}\n\n`
  );
  logPrimed = true;
}

export function spawnLogger(slug: string): StructuredLogSink {
  const emit = (level: LogLevelTag, phase: string, message: string, data?: unknown, durationMs?: number) => {
    if (!logPrimed) primeLogFile();
    const ts = new Date().toISOString();
    const duration = durationMs != null ? ` (${durationMs}ms)` : "";
    const extra = data !== undefined ? `\n    data: ${JSON.stringify(data, null, 2).split("\n").join("\n    ")}` : "";
    const line = `[${ts}] [${level.padEnd(5)}] [${slug}] [${phase}] ${message}${duration}${extra}\n`;
    appendFileSync(DEBUG_LOG_PATH, line);
  };

  return {
    info: (phase, msg, data) => emit("INFO", phase, msg, data),
    warn: (phase, msg, data) => emit("WARN", phase, msg, data),
    error: (phase, msg, data) => emit("ERROR", phase, msg, data),
    debug: (phase, msg, data) => emit("DEBUG", phase, msg, data),
    trace: (phase, msg, data, duration) => emit("TRACE", phase, msg, data, duration),
  };
}
