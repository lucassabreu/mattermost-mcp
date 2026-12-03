/** Идентификатор Mattermost: 26 символов из строчных латинских букв и цифр */
const MATTERMOST_ID_PATTERN = /^[a-z0-9]{26}$/;
/** Имя эмодзи Mattermost: строчные буквы, цифры, _, + и - */
const EMOJI_NAME_PATTERN = /^[a-z0-9_+-]{1,64}$/;

/** Проверка до запроса: id попадает в URL и в имя файла по умолчанию */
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
 * Проверяет поля-идентификаторы аргументов инструмента до любого запроса.
 * @returns текст ошибки для первого неверного поля или undefined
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
