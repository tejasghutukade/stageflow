import { LOCAL_OWNER } from "../../src/owner/ownerScope.js";
import { SANDBOX_MOUNT_PATH } from "../../src/runtime/sandboxContainer.js";
import {
  createContainerToolExecutor,
  type ContainerExecute,
} from "../../src/toolExecutor/container.js";
import { createLocalToolExecutor, type LocalSpawnHook } from "../../src/toolExecutor/local.js";

export function containerExecutorFor(target: {
  containerName: string;
  dockerBin?: string;
  shellEnv?: Record<string, string>;
  execute?: ContainerExecute | ((...args: never[]) => unknown);
}) {
  return createContainerToolExecutor({
    workspace: { owner: LOCAL_OWNER, id: target.containerName, root: SANDBOX_MOUNT_PATH },
    containerName: target.containerName,
    dockerBin: target.dockerBin,
    shellEnv: target.shellEnv,
    execute: target.execute as ContainerExecute | undefined,
  });
}

export function localExecutorFor(cwd: string, spawnHook?: LocalSpawnHook) {
  return createLocalToolExecutor({
    workspace: { owner: LOCAL_OWNER, id: "test", root: cwd },
    ...(spawnHook !== undefined ? { spawnHook } : {}),
  });
}
