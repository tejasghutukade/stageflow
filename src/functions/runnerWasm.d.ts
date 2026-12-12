// The bundler's binary loader turns this import into the wasm file's bytes (runnerBundle.ts).
declare module "@jitl/quickjs-wasmfile-release-sync/wasm" {
  const bytes: Uint8Array;
  export default bytes;
}
