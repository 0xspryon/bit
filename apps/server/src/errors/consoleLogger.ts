/**
 * The server's console logger: Effect's default, with a cause or an error held in a log
 * record written as one readable line.
 *
 * Most of bit's log sites hand their failure over in a record,
 * `Effect.logError("…", { targetId, cause })`, and Effect's default logger prints a `Cause`
 * nested in a record as `cause: { _id: "Cause", reasons: [ [Object ...] ] }` — the line
 * then says that something failed and never what (Follow-ups T review, R1-L2). Here such
 * a value is printed as its chain of tags and messages, the form the 5xx line already uses
 * (`http/serverFaults.ts`). What reaches the error reporter is untouched: `reporting.ts`'s
 * logger reads the log itself, not this rendering.
 */
import { Cause, Logger } from "effect";

import { causeLine, errorChainLine } from "../http/serverFaults";

const readableValue = (value: unknown): unknown =>
  Cause.isCause(value)
    ? causeLine(value)
    : value instanceof Error
      ? errorChainLine(value)
      : value;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" &&
  value !== null &&
  Object.getPrototypeOf(value) === Object.prototype;

/** A log's message parts with each record's causes and errors written as lines. */
export const readableMessage = (message: unknown): unknown => {
  if (!Array.isArray(message)) return message;
  return (message as readonly unknown[]).map((part) => {
    if (!isPlainRecord(part)) return part;
    const values = Object.values(part);
    if (!values.some((value) => Cause.isCause(value) || value instanceof Error))
      return part;
    return Object.fromEntries(
      Object.entries(part).map(([key, value]) => [key, readableValue(value)]),
    );
  });
};

/** Effect's default console logger over {@link readableMessage}. */
export const consoleLogger: Logger.Logger<unknown, void> = Logger.make(
  (options) => {
    Logger.defaultLogger.log({
      ...options,
      message: readableMessage(options.message),
    });
  },
);
