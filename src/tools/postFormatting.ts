import { FileInfo, Post } from "../types.js";

export interface FormattedFile {
  id: string;
  name: string;
  extension: string;
  size: number;
  mime_type: string;
  width?: number;
  height?: number;
}

export interface FormattedPostAttachments {
  file_ids?: string[];
  files?: FormattedFile[];
}

export function formatFile(file: FileInfo): FormattedFile {
  return {
    id: file.id,
    name: file.name,
    extension: file.extension,
    size: file.size,
    mime_type: file.mime_type,
    ...(file.width === undefined ? {} : { width: file.width }),
    ...(file.height === undefined ? {} : { height: file.height }),
  };
}

/** Posts without attachments have no file_ids and files keys, so the output does not grow */
export function formatPostAttachments(post: Post): FormattedPostAttachments {
  const attachments: FormattedPostAttachments = {};
  if (post.file_ids && post.file_ids.length > 0) {
    attachments.file_ids = post.file_ids;
  }
  const files = post.metadata?.files;
  if (files && files.length > 0) {
    attachments.files = files.map(formatFile);
  }
  return attachments;
}

export interface FormattedMessageField {
  title?: string;
  value?: unknown;
  short?: boolean;
}

export type FormattedMessageAttachment = Record<string, unknown> & {
  fields?: FormattedMessageField[];
};

const ATTACHMENT_TEXT_KEYS = [
  "fallback",
  "color",
  "pretext",
  "author_name",
  "title",
  "title_link",
  "text",
  "image_url",
  "thumb_url",
  "footer",
] as const;

function isNonEmptyValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "";
}

function formatMessageAttachment(raw: unknown): FormattedMessageAttachment | undefined {
  if (typeof raw !== "object" || raw === null) {
    return undefined;
  }
  const source = raw as Record<string, unknown>;
  const result: FormattedMessageAttachment = {};
  for (const key of ATTACHMENT_TEXT_KEYS) {
    if (typeof source[key] === "string" && source[key] !== "") {
      result[key] = source[key];
    }
  }
  if (Array.isArray(source.fields)) {
    const fields = source.fields
      .filter((f): f is Record<string, unknown> => typeof f === "object" && f !== null)
      .map(f => ({
        ...(isNonEmptyValue(f.title) ? { title: f.title as string } : {}),
        ...(isNonEmptyValue(f.value) ? { value: f.value } : {}),
        ...(typeof f.short === "boolean" ? { short: f.short } : {}),
      }))
      .filter(f => Object.keys(f).length > 0);
    if (fields.length > 0) {
      result.fields = fields;
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Message attachments (bots/webhooks) from post.props.attachments. Opt-in: callers only
 * spread this when the agent asked for it. Posts without any get no key.
 */
export function formatMessageAttachments(post: Post): { attachments?: FormattedMessageAttachment[] } {
  const raw = post.props?.attachments;
  if (!Array.isArray(raw)) {
    return {};
  }
  const attachments = raw
    .map(formatMessageAttachment)
    .filter((a): a is FormattedMessageAttachment => a !== undefined);
  return attachments.length > 0 ? { attachments } : {};
}
