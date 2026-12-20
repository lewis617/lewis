/**
 * Image dimensions probed from the container header, plus the provider per-side
 * dimension limit.
 *
 * Some vision model gateways reject images whose width or height exceeds
 * MAX_IMAGE_DIMENSION_PX (8192) with a misleading generic 400 error, without
 * regard to pixel count, byte size, or format. Callers detect oversized images
 * here, skip them, and tell the model what to do instead.
 */
export const MAX_IMAGE_DIMENSION_PX = 8192;

export interface ImageDimensions {
  width: number;
  height: number;
}

/** JPEG frame headers (SOF0-SOF15) — the only segments carrying pixel size. */
const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

function u16be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function u16le(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u24le(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function startsWith(
  bytes: Uint8Array,
  signature: number[],
  offset = 0,
): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((byte, i) => bytes[offset + i] === byte);
}

function pngDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  // 8-byte signature, then the IHDR chunk: length(4) type(4) width(4) height(4)
  if (bytes.length < 24) return undefined;
  if (!startsWith(bytes, [0x49, 0x48, 0x44, 0x52], 12)) return undefined; // "IHDR"
  const width =
    (bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19];
  const height =
    (bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23];
  if (width <= 0 || height <= 0) return undefined;
  return { width, height };
}

/** Walk the JPEG marker segments until the frame header (SOFn). */
function jpegDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  let offset = 2; // skip SOI
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = bytes[offset + 1];
    // Padding fill bytes and standalone markers carry no length.
    if (marker === 0xff) {
      offset++;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      offset += 2;
      continue;
    }
    const length = u16be(bytes, offset + 2);
    if (length < 2) return undefined;
    if (SOF_MARKERS.has(marker)) {
      if (offset + 9 >= bytes.length) return undefined;
      const height = u16be(bytes, offset + 5);
      const width = u16be(bytes, offset + 7);
      if (width <= 0 || height <= 0) return undefined;
      return { width, height };
    }
    offset += 2 + length;
  }
  return undefined;
}

function webpDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  // "RIFF" <size> "WEBP" <fourcc> <chunk size> <chunk payload...>
  if (bytes.length < 20) return undefined;
  const fourcc = String.fromCharCode(
    bytes[12],
    bytes[13],
    bytes[14],
    bytes[15],
  );
  if (fourcc === "VP8X") {
    // Extended: 24-bit little-endian (value - 1) for each side.
    if (bytes.length < 30) return undefined;
    return { width: u24le(bytes, 24) + 1, height: u24le(bytes, 27) + 1 };
  }
  if (fourcc === "VP8L") {
    if (bytes.length < 25) return undefined;
    if (bytes[20] !== 0x2f) return undefined;
    // 14 bits width-1, then 14 bits height-1, little-endian bit packing.
    const bits =
      bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }
  if (fourcc === "VP8 ") {
    if (bytes.length < 30) return undefined;
    // Lossy: 3-byte frame tag, then the 0x9d012a start code.
    if (!startsWith(bytes, [0x9d, 0x01, 0x2a], 23)) {
      return undefined;
    }
    return {
      width: u16le(bytes, 26) & 0x3fff,
      height: u16le(bytes, 28) & 0x3fff,
    };
  }
  return undefined;
}

function gifDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  // "GIF87a"/"GIF89a", then the logical screen descriptor.
  if (bytes.length < 10) return undefined;
  const width = u16le(bytes, 6);
  const height = u16le(bytes, 8);
  if (width <= 0 || height <= 0) return undefined;
  return { width, height };
}

/**
 * Read the pixel dimensions straight out of the header. Supports the four
 * formats the gateway accepts (png / jpeg / gif / webp).
 *
 * Returns `undefined` when the format is unknown or the header is truncated —
 * callers must treat that as "unknown", never as "oversized".
 */
export function getImageDimensions(
  bytes: Uint8Array,
): ImageDimensions | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return pngDimensions(bytes);
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return jpegDimensions(bytes);
  }
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) {
    return gifDimensions(bytes);
  }
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return webpDimensions(bytes);
  }
  return undefined;
}

/**
 * Enough base64 to cover a header of any of the supported formats: PNG/WebP/GIF
 * live in the first ~30 bytes, JPEG's SOF segment follows the app segments —
 * a few KB at most (large EXIF/ICC blocks occasionally reach ~64 KB).
 */
const DATA_URL_PREFIX_B64_CHARS = Math.ceil((96 * 1024 * 4) / 3);

export function getImageDimensionsFromDataUrl(
  dataUrl: string,
): ImageDimensions | undefined {
  const comma = dataUrl.indexOf(",");
  if (comma === -1 || !dataUrl.startsWith("data:image/")) return undefined;
  const prefix = dataUrl.slice(
    comma + 1,
    comma + 1 + DATA_URL_PREFIX_B64_CHARS,
  );
  if (prefix.length === 0) return undefined;
  try {
    return getImageDimensions(Buffer.from(prefix, "base64"));
  } catch {
    return undefined;
  }
}

export function exceedsMaxDimension(
  dimensions: ImageDimensions,
  max: number = MAX_IMAGE_DIMENSION_PX,
): boolean {
  return dimensions.width > max || dimensions.height > max;
}

/**
 * One-line, actionable note that replaces an image the gateway would reject.
 * Modelled on opencode's `[N image omitted: ...]` placeholder: the model (and
 * anyone reading the transcript) gets the real size, the bound, and the way
 * out.
 */
export function omittedImageNote(
  dimensions: ImageDimensions,
  sourcePath?: string,
): string {
  const where = sourcePath ? ` Path: ${sourcePath}` : "";
  return (
    `[Image omitted: ${dimensions.width}x${dimensions.height} exceeds the ` +
    `${MAX_IMAGE_DIMENSION_PX}px per-side limit of the vision model gateway, ` +
    `which would reject the whole request. Crop it, split it into smaller ` +
    `images, or downscale it before sending again.${where}]`
  );
}
