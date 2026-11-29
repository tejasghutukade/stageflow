import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { executeUpdateHandOff } from "../../src/update/productionExecutor.js";
import type { UpdateLaunchSpec } from "../../src/update/launchSpec.js";

const updateDir = process.argv[2];
if (updateDir === undefined || updateDir === "") {
  process.stderr.write("missing update dir\n");
  process.exit(2);
}

const journal = JSON.parse(readFileSync(path.join(updateDir, "journal.json"), "utf8")) as {
  updateId: string;
  launch: UpdateLaunchSpec;
};
const home = path.dirname(path.dirname(updateDir));

await executeUpdateHandOff(
  {
    updateId: journal.updateId,
    updateDir,
    launch: journal.launch,
  },
  {
    stopHost: async () => {
      writeFileSync(path.join(updateDir, "host-stopped"), "1");
      rmSync(path.join(home, "host.lock"), { force: true });
    },
  },
);
