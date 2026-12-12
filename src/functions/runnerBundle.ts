// Entry for the self-contained runner bundle (scripts/bundle-function-runner.mjs). The QuickJS wasm
// is inlined, so the bundle runs on any `node` with nothing installed beside it.
import releaseVariant from "@jitl/quickjs-wasmfile-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSSyncVariant,
} from "quickjs-emscripten-core";
// Replaced by the bundler with the wasm file's bytes.
import releaseWasm from "@jitl/quickjs-wasmfile-release-sync/wasm";
import type { QuickJsLoader } from "./child.js";
import { serveFunctionRunner } from "./runner.js";

const loader: QuickJsLoader = async (wasm) => {
  if (wasm !== "release") throw new Error(`the function runner bundle has no ${wasm} build`);
  const bytes = releaseWasm;
  const wasmBinary = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const module = await newQuickJSWASMModuleFromVariant(newVariant(releaseVariant as unknown as QuickJSSyncVariant, { wasmBinary }));
  return { module, wasm, wasmFile: "inline" };
};

serveFunctionRunner(loader);
