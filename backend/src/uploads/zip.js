/**
 * Pure-JS ZIP archive parser and safe extractor (Cloudflare Workers & Browser compatible).
 * Supports Method 0 (Store) and Method 8 (Deflate via DecompressionStream('deflate-raw')).
 * Enforces ZIP bomb limits and path-traversal protection.
 */
import { AppError, sanitizeRelativePath } from '../utils/http.js';

const textDecoder = new TextDecoder('utf-8', { fatal: false });

async function inflateRawBytes(compressed, maxOutputBytes) {
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(compressed).catch(() => {});
  writer.close().catch(() => {});

  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxOutputBytes) {
        await reader.cancel().catch(() => {});
        throw new AppError(400, 'ZIP_BOMB_DETECTED', 'Extracted file inside ZIP exceeds maximum allowed file size.');
      }
      chunks.push(value);
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

export async function extractZipEntries(zipBuffer, limits = {}) {
  const maxFiles = limits.maxFiles ?? 200;
  const maxFileBytes = limits.maxFileBytes ?? 5 * 1024 * 1024;
  const maxTotalBytes = limits.maxTotalBytes ?? 25 * 1024 * 1024;

  const bytes = zipBuffer instanceof Uint8Array ? zipBuffer : new Uint8Array(zipBuffer);
  if (bytes.byteLength < 22) {
    throw new AppError(400, 'INVALID_ZIP', 'Uploaded file is not a valid ZIP archive.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from end
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new AppError(400, 'INVALID_ZIP', 'Could not locate ZIP central directory.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (totalEntries > maxFiles * 2) {
    throw new AppError(400, 'TOO_MANY_FILES', `ZIP contains too many entries (limit: ${maxFiles} files).`);
  }

  let ptr = cdOffset;
  const extracted = [];
  let cumulativeBytes = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (ptr + 46 > bytes.byteLength || view.getUint32(ptr, true) !== 0x02014b50) {
      throw new AppError(400, 'CORRUPT_ZIP', 'Corrupt ZIP central directory entry.');
    }

    const flags = view.getUint16(ptr + 8, true);
    const method = view.getUint16(ptr + 10, true);
    const compressedSize = view.getUint32(ptr + 20, true);
    const uncompressedSize = view.getUint32(ptr + 24, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const externalAttrs = view.getUint32(ptr + 38, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);

    const rawName = textDecoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    // Skip directory entries & macOS resource fork metadata
    if (rawName.endsWith('/') || rawName.startsWith('__MACOSX/')) {
      continue;
    }
    // Reject symlinks (Unix file type 0120000 in upper 16 bits)
    const unixMode = (externalAttrs >>> 16) & 0xf000;
    if (unixMode === 0xa000) {
      throw new AppError(400, 'SYMLINK_FORBIDDEN', `Symbolic links inside ZIP archives are not allowed: ${rawName}`);
    }
    // Reject encrypted ZIP entries
    if (flags & 0x01) {
      throw new AppError(400, 'ENCRYPTED_ZIP', 'Password-protected/encrypted ZIP entries are not supported.');
    }

    const safePath = sanitizeRelativePath(rawName);

    if (extracted.length >= maxFiles) {
      throw new AppError(400, 'TOO_MANY_FILES', `Project exceeds the maximum of ${maxFiles} files.`);
    }
    if (uncompressedSize > maxFileBytes) {
      throw new AppError(
        400,
        'FILE_TOO_LARGE',
        `File "${safePath}" (${(uncompressedSize / (1024 * 1024)).toFixed(2)} MB) exceeds the per-file limit.`
      );
    }

    if (localHeaderOffset + 30 > bytes.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      throw new AppError(400, 'CORRUPT_ZIP', `Invalid local file header for "${safePath}".`);
    }

    const lNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compressedSize;

    if (dataEnd > bytes.byteLength) {
      throw new AppError(400, 'CORRUPT_ZIP', `Truncated data for "${safePath}".`);
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd);
    let contentBytes;

    if (method === 0) {
      if (compressedSlice.byteLength > maxFileBytes) {
        throw new AppError(400, 'FILE_TOO_LARGE', `File "${safePath}" exceeds per-file size limit.`);
      }
      contentBytes = new Uint8Array(compressedSlice);
    } else if (method === 8) {
      contentBytes = await inflateRawBytes(compressedSlice, maxFileBytes);
    } else {
      throw new AppError(400, 'UNSUPPORTED_ZIP_METHOD', `Unsupported ZIP compression method (${method}) for "${safePath}".`);
    }

    cumulativeBytes += contentBytes.byteLength;
    if (cumulativeBytes > maxTotalBytes) {
      throw new AppError(
        400,
        'PROJECT_TOO_LARGE',
        `Extracted project size exceeds the ${(maxTotalBytes / (1024 * 1024)).toFixed(0)} MB project limit.`
      );
    }

    extracted.push({
      filePath: safePath,
      fileName: safePath.split('/').pop(),
      bytes: contentBytes,
    });
  }

  if (extracted.length === 0) {
    throw new AppError(400, 'EMPTY_ZIP', 'The uploaded ZIP archive does not contain any valid files.');
  }

  return extracted;
}
