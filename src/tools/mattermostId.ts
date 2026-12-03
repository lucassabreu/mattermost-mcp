/** Mattermost identifier: 26 characters of lowercase Latin letters and digits */
const MATTERMOST_ID_PATTERN = /^[a-z0-9]{26}$/;
/** Mattermost emoji name: lowercase letters, digits, _, + and - */
const EMOJI_NAME_PATTERN = /^[a-z0-9_+-]{1,64}$/;

/** Check before the request: the id ends up in the URL and in the default file name */
export function isValidMattermostId(id: unknown): id is string {
  return typeof id === "string" && MATTERMOST_ID_PATTERN.test(id);
}

export function isValidEmojiName(name: unknown): name is string {
  return typeof name === "string" && EMOJI_NAME_PATTERN.test(name);
}

export function createInvalidIdMessage(field: string): string {
  return `Invalid ${field}: expected a 26-character Mattermost id`;
}

export const INVALID_EMOJI_NAME_MESSAGE = "Invalid emoji_name: expected lowercase letters, digits, _, + or - (without colons)";

/**
 * Validates the identifier fields of the tool arguments before any request.
 * @returns the error text for the first invalid field, or undefined
 */
export function findInvalidIdField(
  args: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): string | undefined {
  for (const field of required) {
    if (!isValidMattermostId(args[field])) {
      return createInvalidIdMessage(field);
    }
  }
  for (const field of optional) {
    const value = args[field];
    if (value !== undefined && value !== null && value !== "" && !isValidMattermostId(value)) {
      return createInvalidIdMessage(field);
    }
  }
  return undefined;
}
