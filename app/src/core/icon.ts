// Validation and header-probing helpers for custom raster icon references ("image:<16hex>.png")
// stored in config.yaml and resolved to data:image/png;base64,... URIs by the main process.
// Pure: no Electron, no Node, no DOM.

export const IMAGE_ICON_PREFIX = 'image:';
export const IMAGE_ICON_RE = /^image:([a-f0-9]{16})\.png$/;
export const MAX_ICON_FILE_BYTES = 5 * 1024 * 1024; // 5 MB max input raster file size
export const MAX_ICON_DIMENSION = 8192; // max width/height before decode (prevents decompression bombs)
export const ICON_PNG_SIZE = 128; // normalized 128x128 PNG
export const ALLOWED_ICON_EXTENSIONS = ['png', 'jpg', 'jpeg'] as const;

export function hasImageIconPrefix(v: unknown): boolean {
  return typeof v === 'string' && v.trimStart().toLowerCase().startsWith(IMAGE_ICON_PREFIX);
}

export function isImageIconRef(v: unknown): v is string {
  return typeof v === 'string' && IMAGE_ICON_RE.test(v);
}

export function imageIconFilename(ref: string): string | null {
  const m = IMAGE_ICON_RE.exec(ref);
  return m ? `${m[1]!}.png` : null;
}

export function isDataPngUri(v: unknown): v is string {
  return typeof v === 'string' && v.startsWith('data:image/png;base64,');
}

export type RasterDimensions = { format: 'png' | 'jpeg'; width: number; height: number };

// Reads PNG (IHDR) or JPEG (SOF0..SOF15) dimensions directly from file header bytes so oversized
// decompression bombs (e.g. 20000x20000 PNG) are refused before any image decoder allocates memory.
export function probeRasterDimensions(buf: Uint8Array): RasterDimensions | null {
  // PNG: 8-byte signature + 4-byte IHDR length (13) + "IHDR" + 4-byte width + 4-byte height.
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf[12] === 0x49 &&
    buf[13] === 0x48 &&
    buf[14] === 0x44 &&
    buf[15] === 0x52
  ) {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { format: 'png', width, height };
    return null;
  }

  // JPEG: SOI (FF D8), then walk marker segments until a Start-Of-Frame marker.
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 1 < buf.length) {
      if (buf[i] !== 0xff) return null;
      while (i < buf.length && buf[i] === 0xff) i++;
      if (i >= buf.length) return null;
      const marker = buf[i++]!;
      // EOI or SOS: image data starts without an SOF header.
      if (marker === 0xd9 || marker === 0xda) return null;
      // Standalone markers without a length field (TEM, RST0..RST7, SOI).
      if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (i + 2 > buf.length) return null;
      const segLen = (buf[i]! << 8) | buf[i + 1]!;
      if (segLen < 2 || i + segLen > buf.length) return null;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (segLen < 7) return null;
        const height = (buf[i + 3]! << 8) | buf[i + 4]!;
        const width = (buf[i + 5]! << 8) | buf[i + 6]!;
        if (width > 0 && height > 0) return { format: 'jpeg', width, height };
        return null;
      }
      i += segLen;
    }
  }

  return null;
}
