/**
 * Lazy access to the optional `sharp` image codec.
 *
 * ## Why lazy, and why a runtime require
 *
 * `sharp` must never be pulled in by a plain `import`:
 *
 * - It is a native module — its wrapper does `require("../src/build/Release/
 *   sharp-<platform>.node")` *relative to its own directory* and falls back to
 *   `@img/sharp-<platform>/sharp.node`. Bundlers therefore cannot inline it, and
 *   a top-level import would drag a `.node` file into the bundle.
 * - It is optional: a machine may not have a compatible native build; evaluating
 *   `require("sharp")` during module load would throw and take down any process
 *   that loads the SDK barrel. Same rule as `utils/ripgrep.ts` — optional
 *   runtime dependencies are resolved lazily and memoised, so a missing one only
 *   costs the feature that needs it (an image without a codec, grep without rg).
 *
 * So resolution happens on first use, through `createRequire(import.meta.url)`
 * from this package's own `node_modules` — a *runtime* require the bundler does
 * not match, keeping the bundle free of both the module and a load-time
 * dependency on it.
 *
 * ## Failure memory
 *
 * The result (including "unavailable") is memoised for the life of the process,
 * so a missing codec costs one failed resolution rather than one per image.
 * {@link resetImageProcessor} forgets the memoised result for tests.
 */
import { resolveFromAnchors } from "./cliHome.js";
import { logger } from "./globalLogger.js";
import { isPackageOnDisk } from "./packageOnDisk.js";

export interface SharpMetadata {
  width?: number;
  height?: number;
  /** Container format, e.g. `png` / `jpeg` / `webp` / `gif` / `svg`. */
  format?: string;
  hasAlpha?: boolean;
}

/**
 * The slice of sharp's chainable API this codebase uses. Structural typing keeps
 * the SDK compiling without sharp's own types (and without a dependency on a
 * package that may not be installed).
 */
export interface SharpImage {
  metadata(): Promise<SharpMetadata>;
  resize(
    width: number,
    height: number,
    options?: { fit?: "inside"; withoutEnlargement?: boolean },
  ): SharpImage;
  png(options?: { compressionLevel?: number; palette?: boolean }): SharpImage;
  webp(options?: { quality?: number }): SharpImage;
  jpeg(options?: { quality?: number }): SharpImage;
  flatten(options?: {
    background?: { r: number; g: number; b: number };
  }): SharpImage;
  toBuffer(): Promise<Buffer>;
}

/**
 * Raw-pixel input. The prebuilt libvips has no BMP loader (see
 * `utils/bmpTranscode.ts`), so a clipboard BMP reaches the encoder as pixels
 * instead of bytes — that is the only reason this option exists.
 */
export interface SharpRawInput {
  width: number;
  height: number;
  channels: 3 | 4;
}

export interface SharpInputOptions {
  raw?: SharpRawInput;
}

export interface SharpFactory {
  (input: Buffer, options?: SharpInputOptions): SharpImage;
  /** Populated at require time; `vips` doubles as a "the native side loaded" check. */
  versions?: { vips?: string };
}

let cached: SharpFactory | undefined;
let resolutionAttempted = false;

/**
 * Require sharp and check it is usable. Never throws: an absent package, a
 * missing platform build, a failed `dlopen` all come back as `undefined`, with
 * the underlying error logged once so an operator can tell the three apart.
 *
 * A package that is not on disk is reported as missing *without* asking Node to
 * resolve it — see {@link isPackageOnDisk} for why the probe itself is the
 * hazard.
 *
 * `requireFn` is injectable so tests can exercise every outcome without the real
 * module.
 */
export function resolveSharp(requireFn: NodeRequire): SharpFactory | undefined {
  if (!isPackageOnDisk(requireFn, "sharp")) return undefined;
  try {
    const loaded: unknown = requireFn("sharp");
    if (typeof loaded !== "function") {
      logger.warn("sharp resolved to a non-callable value; image resizing off");
      return undefined;
    }
    const factory = loaded as SharpFactory;
    if (typeof factory.versions?.vips !== "string") {
      logger.warn(
        "sharp loaded without a libvips version; the native build is unusable",
      );
      return undefined;
    }
    return factory;
  } catch (error) {
    logger.warn("sharp is unavailable, images will not be resized:", error);
    return undefined;
  }
}

/**
 * The image codec, or `undefined` when this process cannot resize images.
 * Resolved once on first call — callers on a hot path pay a single boolean
 * check after that.
 *
 * Looked up through both anchors (`cliHome.ts`): an install that cannot see the
 * wrapper from its own position still finds the downloaded copy.
 */
export function getImageProcessor(): SharpFactory | undefined {
  if (!resolutionAttempted) {
    resolutionAttempted = true;
    cached = resolveFromAnchors(resolveSharp);
  }
  return cached;
}

/**
 * Forget the memoised result so the next {@link getImageProcessor} resolves
 * again. Called by the runtime-dependency installer once sharp is on disk (a
 * process that asked for the codec before the download finished would otherwise
 * keep "images unavailable" for its whole lifetime). Also used by tests.
 */
export function resetImageProcessor(): void {
  cached = undefined;
  resolutionAttempted = false;
}
