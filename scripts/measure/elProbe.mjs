// Preloaded into the Host under test (node --import). Records event-loop delay and writes it to a file.
// SIGUSR2 clears the histogram so the harness can measure one window.
import { monitorEventLoopDelay } from "node:perf_hooks";
import { writeFileSync } from "node:fs";

const file = process.env.SF_EL_PROBE_FILE;
if (file) {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const write = () => {
    writeFileSync(
      file,
      JSON.stringify({
        p50_ms: histogram.percentile(50) / 1e6,
        p99_ms: histogram.percentile(99) / 1e6,
        max_ms: histogram.max / 1e6,
        samples: histogram.count,
      }),
    );
  };
  setInterval(write, 250).unref();
  process.on("SIGUSR2", () => {
    histogram.reset();
    write();
  });
}
