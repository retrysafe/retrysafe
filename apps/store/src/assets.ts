/**
 * The static files every page uses: the fonts (with their licence), the tab icon and the two share
 * images. They are packed into the Worker (assets.generated.ts) and served from the site's own
 * domain, so no page calls Google Fonts or any other site.
 */
import { GENERATED_ASSETS, type GeneratedAsset } from "./assets.generated.ts";

/** Fonts never change under the same file name. Icons and share images may, so they cache for a day. */
const FONT_CACHE = "public, max-age=31536000, immutable";
const OTHER_CACHE = "public, max-age=86400";

/** Paths that answer with the same file as another path. */
const ALIASES: Readonly<Record<string, string>> = {
  "/favicon.ico": "/favicon.png",
};

const decoded = new Map<string, Uint8Array>();

function bytesOf(path: string, base64: string): Uint8Array {
  let bytes = decoded.get(path);
  if (bytes === undefined) {
    const binary = atob(base64);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    decoded.set(path, bytes);
  }
  return bytes;
}

/** True for a path this module serves. */
export function isAssetPath(pathname: string): boolean {
  const path = ALIASES[pathname] ?? pathname;
  return Object.hasOwn(GENERATED_ASSETS, path);
}

/** The file for a path, or null. Only GET and HEAD reach it. */
export function serveAsset(pathname: string): Response | null {
  const path = ALIASES[pathname] ?? pathname;
  const asset = Object.hasOwn(GENERATED_ASSETS, path) ? GENERATED_ASSETS[path] : undefined;
  if (asset === undefined) return null;
  return assetResponse(path, asset);
}

/** The answer for one packed file. Also used for files a deployment hands the handler (the report card). */
export function assetResponse(path: string, asset: GeneratedAsset): Response {
  const bytes = bytesOf(path, asset.base64);
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": asset.type,
      "content-length": String(bytes.length),
      "cache-control": path.startsWith("/fonts/") ? FONT_CACHE : OTHER_CACHE,
      etag: `"${asset.sha256.slice(0, 16)}"`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    },
  });
}

/** Every served path, for tests. */
export function assetPaths(): string[] {
  return Object.keys(GENERATED_ASSETS);
}
