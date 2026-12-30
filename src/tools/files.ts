import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { pipeline } from "node:stream/promises";
import { HTTP_STATUS_FORBIDDEN, HTTP_STATUS_NOT_FOUND, PRIVATE_DIRECTORY_MODE } from "../authentication/constants.js";
import { MattermostClient, MattermostRequestError } from "../client.js";
import { DownloadFileArgs, FileInfo, GetFileInfoArgs } from "../types.js";
import { createErrorResult } from "./errorResult.js";
import { isValidMattermostId } from "./mattermostId.js";
import { formatFile } from "./postFormatting.js";

export const PARTIAL_FILE_SUFFIX = ".part";
export const INLINE_IMAGE_MAX_BYTES = 1024 * 1024;
/** Raster formats only: MCP clients reject SVG and rare types */
export const INLINE_IMAGE_MIME_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
export const INVALID_FILE_ID_MESSAGE = "Invalid file_id: expected a 26-character Mattermost id";
export const INLINE_SKIPPED_SIZE_REASON = "Inline skipped: file is larger than 1 MB";
export const INLINE_SKIPPED_READ_FAILED_REASON = "Inline skipped: the saved file could not be read";
export const OUTPUT_PATH_NOT_RELATIVE_MESSAGE =
  "Invalid output_path: it must be a relative path inside the download directory (absolute paths, ~ and drive letters are not allowed)";
export const OUTPUT_PATH_OUTSIDE_MESSAGE = "Invalid output_path: it points outside the download directory";

const FILE_NOT_FOUND_ERROR_CODE = "ENOENT";
const PATH_SEPARATOR_PATTERN = /[\\/]/;
const TRAILING_SEPARATORS_PATTERN = /[\\/]+$/;
const NAMES_OUTSIDE_DIRECTORY = ["", ".", ".."];
const HOME_DIRECTORY_SHORTCUT = "~";
const DRIVE_LETTER_PATTERN = /^[a-zA-Z]:/;
const SHARED_WRITE_PERMISSION_BITS = 0o022;

export function createInlineSkippedTypeReason(mimeType: string): string {
  return `Inline skipped: ${mimeType} is not one of ${INLINE_IMAGE_MIME_TYPES.join(", ")}`;
}

export function createFileNotFoundMessage(fileId: string): string {
  return `File ${fileId} not found or not accessible`;
}

export function createFileForbiddenMessage(fileId: string): string {
  return `No permission to access file ${fileId}`;
}

export function createFileExistsMessage(path: string): string {
  return `A file already exists at ${path}. Pass overwrite=true to replace it.`;
}

/** Destination path error: the text goes to the model as is */
export class DownloadPathError extends Error {}

/** Disk operations after download, replaced in tests without global mocks */
export interface DownloadFileSystem {
  rm(path: string, options: { force: boolean }): Promise<void>;
  stat(path: string): Promise<{ size: number; isDirectory(): boolean }>;
  readFile(path: string): Promise<Buffer>;
}

export interface DownloadFileDependencies {
  /** Absolute folder every download is confined to */
  downloadDirectory: string;
  fileSystem?: DownloadFileSystem;
}

export const NODE_FILE_SYSTEM: DownloadFileSystem = { rm, stat, readFile };

export type InlineImageDecision = { inline: true } | { inline: false; reason: string };

export interface DownloadTargetOptions {
  outputPath?: string;
  fileInfo: Pick<FileInfo, "id" | "name">;
  /** Real path of the download directory, see prepareDownloadDirectory */
  downloadDirectory: string;
  stat?: (path: string) => Promise<{ isDirectory(): boolean }>;
}

export const getFileInfoTool: Tool = {
  name: "mattermost_get_file_info",
  description: "Get metadata of a file attached to a Mattermost post: name, extension, size, MIME type, image width and height, post ID. File IDs come from file_ids and files in channel history and thread replies.",
  inputSchema: {
    type: "object",
    properties: {
      file_id: {
        type: "string",
        description: "The ID of the file (26 characters)",
      },
    },
    required: ["file_id"],
  },
};

export const downloadFileTool: Tool = {
  name: "mattermost_download_file",
  description: "Download a file attached to a Mattermost post to the server's download directory and return its absolute path and metadata. Files can only be saved inside the download directory (configured by the user, by default the system temporary directory /mattermost-mcp). Without output_path the file is saved as {file_id}_{name}, replacing an earlier download of the same file. With inline=true a PNG, JPEG, GIF or WebP image up to 1 MB is also returned as image content; for other types or larger files the response explains why inline was skipped.",
  inputSchema: {
    type: "object",
    properties: {
      file_id: {
        type: "string",
        description: "The ID of the file (26 characters)",
      },
      output_path: {
        type: "string",
        description: "Relative path inside the download directory. An existing directory or a path ending with / is a directory: the file is saved inside it with its original name. Any other path is the file path. Missing directories are created. Absolute paths, ~ and paths that leave the download directory are rejected.",
      },
      overwrite: {
        type: "boolean",
        description: "If true, replace an existing file at output_path. Without it an existing file is never overwritten.",
        default: false,
      },
      inline: {
        type: "boolean",
        description: "If true, also return the image as image content when it is image/png, image/jpeg, image/gif or image/webp and not larger than 1 MB",
        default: false,
      },
    },
    required: ["file_id"],
  },
};

/** The server-provided name is reduced to its basename so it cannot escape the destination folder */
export function sanitizeFileName(name: string, fallback: string): string {
  const baseName = name.split(PATH_SEPARATOR_PATTERN).pop() ?? "";
  return NAMES_OUTSIDE_DIRECTORY.includes(baseName) ? fallback : baseName;
}

function isErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

/** True when candidate is the directory itself or below it */
export function isInsideDirectory(directory: string, candidate: string): boolean {
  const relativePath = relative(directory, candidate);
  return relativePath === "" || (!relativePath.startsWith(`..${sep}`) && relativePath !== ".." && !isAbsolute(relativePath));
}

/**
 * Checks output_path without touching the disk, so an unsafe path is refused before any request.
 * @throws DownloadPathError for absolute paths, ~, drive letters and paths that leave the directory
 */
export function assertSafeOutputPath(outputPath: string, downloadDirectory: string): void {
  if (
    isAbsolute(outputPath) ||
    win32.isAbsolute(outputPath) ||
    DRIVE_LETTER_PATTERN.test(outputPath) ||
    outputPath.startsWith(HOME_DIRECTORY_SHORTCUT)
  ) {
    throw new DownloadPathError(OUTPUT_PATH_NOT_RELATIVE_MESSAGE);
  }
  const normalizedPath = outputPath.replace(/\\/g, "/");
  if (!isInsideDirectory(downloadDirectory, resolve(downloadDirectory, normalizedPath))) {
    throw new DownloadPathError(OUTPUT_PATH_OUTSIDE_MESSAGE);
  }
}

/**
 * Creates the download directory (0700) and returns its real path.
 * A directory or symlink owned by another user is refused: in a shared /tmp it could be planted to redirect writes.
 */
export async function prepareDownloadDirectory(downloadDirectory: string): Promise<string> {
  await mkdir(downloadDirectory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const currentUserId = typeof process.getuid === "function" ? process.getuid() : undefined;
  const linkStats = await lstat(downloadDirectory);
  const realDirectory = await realpath(downloadDirectory);
  const directoryStats = await stat(realDirectory);
  if (!directoryStats.isDirectory()) {
    throw new DownloadPathError(`Download directory ${downloadDirectory} is not a directory`);
  }
  if (currentUserId !== undefined) {
    if (linkStats.uid !== currentUserId || directoryStats.uid !== currentUserId) {
      throw new DownloadPathError(`Download directory ${downloadDirectory} is owned by another user, refusing to write there`);
    }
    if ((directoryStats.mode & SHARED_WRITE_PERMISSION_BITS) !== 0) {
      throw new DownloadPathError(
        `Download directory ${downloadDirectory} is writable by group or others. Run chmod go-w ${realDirectory}, then retry.`,
      );
    }
  }
  return realDirectory;
}

/** Real path of the deepest existing ancestor, so a symlink inside the directory cannot lead outside */
async function realpathOfDeepestExistingAncestor(path: string): Promise<string> {
  let current = path;
  for (;;) {
    try {
      return join(await realpath(current), relative(current, path));
    } catch (error) {
      if (!isErrorWithCode(error, FILE_NOT_FOUND_ERROR_CODE)) {
        throw error;
      }
      const parent = dirname(current);
      if (parent === current) {
        throw error;
      }
      current = parent;
    }
  }
}

async function assertInsideAfterSymlinks(downloadDirectory: string, path: string): Promise<void> {
  if (!isInsideDirectory(downloadDirectory, await realpathOfDeepestExistingAncestor(path))) {
    throw new DownloadPathError(OUTPUT_PATH_OUTSIDE_MESSAGE);
  }
}

export async function resolveDownloadTarget(options: DownloadTargetOptions): Promise<string> {
  const { outputPath, fileInfo, downloadDirectory, stat: statPath = stat } = options;
  const fileName = sanitizeFileName(fileInfo.name, fileInfo.id);

  if (outputPath === undefined || outputPath === "") {
    return join(downloadDirectory, `${fileInfo.id}_${fileName}`);
  }

  assertSafeOutputPath(outputPath, downloadDirectory);
  const normalizedPath = outputPath.replace(/\\/g, "/");

  let targetPath: string;
  if (TRAILING_SEPARATORS_PATTERN.test(normalizedPath)) {
    targetPath = join(resolve(downloadDirectory, normalizedPath.replace(TRAILING_SEPARATORS_PATTERN, "")), fileName);
  } else {
    const absolutePath = resolve(downloadDirectory, normalizedPath);
    try {
      const stats = await statPath(absolutePath);
      targetPath = stats.isDirectory() ? join(absolutePath, fileName) : absolutePath;
    } catch (error) {
      if (!isErrorWithCode(error, FILE_NOT_FOUND_ERROR_CODE)) {
        throw error;
      }
      targetPath = absolutePath;
    }
  }

  if (!isInsideDirectory(downloadDirectory, targetPath) || targetPath === downloadDirectory) {
    throw new DownloadPathError(OUTPUT_PATH_OUTSIDE_MESSAGE);
  }
  await assertInsideAfterSymlinks(downloadDirectory, dirname(targetPath));
  return targetPath;
}

/** An existing entry at the target is replaced only with overwrite; a symlink is never written through */
export async function assertTargetWritable(targetPath: string, overwrite: boolean): Promise<void> {
  let targetStats;
  try {
    targetStats = await lstat(targetPath);
  } catch (error) {
    if (isErrorWithCode(error, FILE_NOT_FOUND_ERROR_CODE)) {
      return;
    }
    throw error;
  }
  if (targetStats.isDirectory()) {
    throw new DownloadPathError(`A directory already exists at ${targetPath}`);
  }
  if (!overwrite) {
    throw new DownloadPathError(createFileExistsMessage(targetPath));
  }
}

/** Write to a temporary file and rename: on failure the old file at the same path is untouched, parallel downloads do not collide */
export async function saveDownload(
  openBody: () => Promise<NodeJS.ReadableStream>,
  targetPath: string,
  fileSystem: DownloadFileSystem = NODE_FILE_SYSTEM,
): Promise<void> {
  const partialPath = join(dirname(targetPath), `.${basename(targetPath)}.${randomUUID()}${PARTIAL_FILE_SUFFIX}`);
  try {
    await pipeline(await openBody(), createWriteStream(partialPath, { flags: "wx" }));
    await rename(partialPath, targetPath);
  } catch (error) {
    await fileSystem.rm(partialPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function decideInlineImage(mimeType: string, byteLength: number): InlineImageDecision {
  if (!INLINE_IMAGE_MIME_TYPES.includes(mimeType)) {
    return { inline: false, reason: createInlineSkippedTypeReason(mimeType) };
  }
  if (byteLength > INLINE_IMAGE_MAX_BYTES) {
    return { inline: false, reason: INLINE_SKIPPED_SIZE_REASON };
  }
  return { inline: true };
}

function describeFileError(error: unknown, fileId: string): string {
  if (error instanceof DownloadPathError) {
    return error.message;
  }
  if (error instanceof MattermostRequestError) {
    if (error.status === HTTP_STATUS_NOT_FOUND) {
      return createFileNotFoundMessage(fileId);
    }
    if (error.status === HTTP_STATUS_FORBIDDEN) {
      return createFileForbiddenMessage(fileId);
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export async function handleGetFileInfo(
  client: MattermostClient,
  args: GetFileInfoArgs
) {
  const { file_id } = args;
  if (!isValidMattermostId(file_id)) {
    return createErrorResult(INVALID_FILE_ID_MESSAGE);
  }

  try {
    const fileInfo = await client.getFileInfo(file_id);

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ...formatFile(fileInfo),
            ...(fileInfo.post_id ? { post_id: fileInfo.post_id } : {}),
          }, null, 2),
        },
      ],
    };
  } catch (error) {
    console.error("Error getting file info:", error);
    return createErrorResult(describeFileError(error, file_id));
  }
}

export async function handleDownloadFile(
  client: MattermostClient,
  args: DownloadFileArgs,
  dependencies: DownloadFileDependencies = { downloadDirectory: client.downloadDirectory }
) {
  const { file_id, output_path, inline = false, overwrite = false } = args;
  if (!isValidMattermostId(file_id)) {
    return createErrorResult(INVALID_FILE_ID_MESSAGE);
  }
  if (output_path !== undefined && typeof output_path !== "string") {
    return createErrorResult(OUTPUT_PATH_NOT_RELATIVE_MESSAGE);
  }
  const { fileSystem = NODE_FILE_SYSTEM, downloadDirectory } = dependencies;

  try {
    if (output_path) {
      assertSafeOutputPath(output_path, resolve(downloadDirectory));
    }
    const realDownloadDirectory = await prepareDownloadDirectory(downloadDirectory);
    const fileInfo = await client.getFileInfo(file_id);
    let inlineDecision = inline ? decideInlineImage(fileInfo.mime_type, fileInfo.size) : undefined;
    const targetPath = await resolveDownloadTarget({
      outputPath: output_path,
      fileInfo: { id: file_id, name: fileInfo.name },
      downloadDirectory: realDownloadDirectory,
      stat: fileSystem.stat,
    });
    /* The default path belongs to the server and is bound to file_id, re-downloading overwrites the file */
    await assertTargetWritable(targetPath, overwrite || !output_path);
    await mkdir(dirname(targetPath), { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
    await assertInsideAfterSymlinks(realDownloadDirectory, dirname(targetPath));

    await saveDownload(() => client.downloadFile(file_id), targetPath, fileSystem);

    let imageData: string | undefined;
    if (inlineDecision?.inline) {
      try {
        const actualSize = (await fileSystem.stat(targetPath)).size;
        if (actualSize > INLINE_IMAGE_MAX_BYTES) {
          inlineDecision = { inline: false, reason: INLINE_SKIPPED_SIZE_REASON };
        } else {
          imageData = (await fileSystem.readFile(targetPath)).toString("base64");
        }
      } catch (error) {
        /* The file is already saved, so an inline read failure must not turn success into an error */
        console.error("Error reading file for inline:", error);
        inlineDecision = { inline: false, reason: INLINE_SKIPPED_READ_FAILED_REASON };
      }
    }

    const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
      {
        type: "text",
        text: JSON.stringify({
          path: targetPath,
          id: fileInfo.id,
          name: fileInfo.name,
          size: fileInfo.size,
          mime_type: fileInfo.mime_type,
          ...(inlineDecision && !inlineDecision.inline ? { inline_skipped_reason: inlineDecision.reason } : {}),
        }, null, 2),
      },
    ];
    if (imageData !== undefined) {
      content.push({ type: "image", data: imageData, mimeType: fileInfo.mime_type });
    }

    return { content };
  } catch (error) {
    console.error("Error downloading file:", error);
    return createErrorResult(describeFileError(error, file_id));
  }
}
