/**
 * Test support: a local recorder and a reporter sending to it, with the logger layer a
 * test installs beside its world's own, as `main.ts` installs the reporting logger.
 *
 * Nothing in the server imports it.
 */
import { Layer, Logger } from "effect";

import { itemsOf, startRecorder } from "../recorder";
import { initErrorReporting, reportingLogger } from "../reporting";

export interface ReportingProbe {
  /** The reporting logger, merged with whatever loggers are already installed. */
  readonly layer: Layer.Layer<never>;
  /** The reporting logger itself, for a world that installs its own set. */
  readonly logger: Logger.Logger<unknown, void>;
  /** Every event the recorder holds, once the reporter has sent what it queued. */
  readonly events: () => Promise<readonly Record<string, unknown>[]>;
  readonly close: () => Promise<void>;
}

export const reportingProbe = async (): Promise<ReportingProbe> => {
  const recorder = await startRecorder();
  const reporter = await initErrorReporting({
    dsn: recorder.dsn,
    release: "bit@0.0.0-test",
    environment: "test",
    processHandlers: false,
  });
  if (reporter === undefined) throw new Error("reporting did not start");
  const logger = reportingLogger(reporter);
  return {
    layer: Logger.layer([logger], { mergeWithExisting: true }),
    logger,
    events: async () => {
      await reporter.flush(2_000);
      return itemsOf(recorder.envelopes(), "event");
    },
    close: async () => {
      await reporter.close(2_000);
      await recorder.stop();
    },
  };
};
