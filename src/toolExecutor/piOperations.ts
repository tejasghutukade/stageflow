import type {
  BashOperations,
  EditOperations,
  ReadOperations,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type { ToolExecutor } from "./types.js";

const MAX_TIMEOUT_MS = 2_147_483_647;
const IMAGE_SNIFF_BYTES = 4100;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
  }
  return timeoutMs;
}

function startsWith(buffer: Buffer, bytes: number[]): boolean {
  return buffer.length >= bytes.length && bytes.every((byte, index) => buffer[index] === byte);
}

function startsWithAscii(buffer: Buffer, offset: number, text: string): boolean {
  if (buffer.length < offset + text.length) return false;
  for (let index = 0; index < text.length; index += 1) {
    if (buffer[offset + index] !== text.charCodeAt(index)) return false;
  }
  return true;
}

function isPng(buffer: Buffer): boolean {
  return buffer.length >= 16 && buffer.readUInt32BE(PNG_SIGNATURE.length) === 13 && startsWithAscii(buffer, 12, "IHDR");
}

function isAnimatedPng(buffer: Buffer): boolean {
  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= buffer.length) {
    const chunkLength = buffer.readUInt32BE(offset);
    if (startsWithAscii(buffer, offset + 4, "acTL")) return true;
    if (startsWithAscii(buffer, offset + 4, "IDAT")) return false;
    const next = offset + 8 + chunkLength + 4;
    if (next <= offset || next > buffer.length) return false;
    offset = next;
  }
  return false;
}

function isBmp(buffer: Buffer): boolean {
  if (buffer.length < 26) return false;
  const declaredFileSize = buffer.readUInt32LE(2);
  const pixelDataOffset = buffer.readUInt32LE(10);
  const dibHeaderSize = buffer.readUInt32LE(14);
  if (declaredFileSize !== 0 && declaredFileSize < 26) return false;
  if (pixelDataOffset < 14 + dibHeaderSize) return false;
  if (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize) return false;
  let colorPlanes: number;
  let bitsPerPixel: number;
  if (dibHeaderSize === 12) {
    colorPlanes = buffer.readUInt16LE(22);
    bitsPerPixel = buffer.readUInt16LE(24);
  } else if (dibHeaderSize >= 40 && dibHeaderSize <= 124) {
    if (buffer.length < 30) return false;
    colorPlanes = buffer.readUInt16LE(26);
    bitsPerPixel = buffer.readUInt16LE(28);
  } else {
    return false;
  }
  return colorPlanes === 1 && [1, 4, 8, 16, 24, 32].includes(bitsPerPixel);
}

/** The image types Pi's `read` sends as attachments, detected from a file's first bytes. */
export function detectImageMimeType(head: Buffer): string | null {
  const buffer = head.subarray(0, IMAGE_SNIFF_BYTES);
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return buffer[3] === 0xf7 ? null : "image/jpeg";
  if (startsWith(buffer, PNG_SIGNATURE)) return isPng(buffer) && !isAnimatedPng(buffer) ? "image/png" : null;
  if (startsWithAscii(buffer, 0, "GIF87a") || startsWithAscii(buffer, 0, "GIF89a")) return "image/gif";
  if (startsWithAscii(buffer, 0, "RIFF") && startsWithAscii(buffer, 8, "WEBP")) return "image/webp";
  if (startsWithAscii(buffer, 0, "BM") && isBmp(buffer)) return "image/bmp";
  return null;
}

export function toReadOperations(executor: ToolExecutor): ReadOperations {
  return {
    readFile: (absolutePath) => executor.readFile(absolutePath),
    access: (absolutePath) => executor.access(absolutePath),
    detectImageMimeType: async (absolutePath) => detectImageMimeType(await executor.readFile(absolutePath)),
  };
}

export function toWriteOperations(executor: ToolExecutor): WriteOperations {
  return {
    writeFile: (absolutePath, content) => executor.writeFile(absolutePath, content),
    mkdir: (dir) => executor.mkdir(dir),
  };
}

export function toEditOperations(executor: ToolExecutor): EditOperations {
  return {
    readFile: (absolutePath) => executor.readFile(absolutePath),
    writeFile: (absolutePath, content) => executor.writeFile(absolutePath, content),
    access: (absolutePath) => executor.access(absolutePath, "readwrite"),
  };
}

function hasCode(err: unknown, code: string): boolean {
  return err instanceof Error && (err as Error & { code?: unknown }).code === code;
}

/** Keeps Pi's `aborted` and `timeout:<seconds>` error messages, which its bash tool turns into result text. */
export function toBashOperations(executor: ToolExecutor): BashOperations {
  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      const timeoutMs = resolveTimeoutMs(timeout);
      if (signal?.aborted) throw new Error("aborted");
      try {
        const result = await executor.exec({
          command,
          cwd,
          onData,
          ...(signal !== undefined ? { signal } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(env !== undefined ? { env } : {}),
        });
        return { exitCode: result.exitCode };
      } catch (err) {
        if (hasCode(err, "aborted")) throw new Error("aborted");
        if (hasCode(err, "timeout")) throw new Error(`timeout:${timeout}`);
        throw err;
      }
    },
  };
}
