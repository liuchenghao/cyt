// Shared by the browser and Node. File bytes and model input have different budgets.
export const REQUIREMENTS_FILE_MIB = 50
export const REQUIREMENTS_FILE_BYTES = REQUIREMENTS_FILE_MIB * 1024 * 1024
export const REQUIREMENTS_TEXT_CHARS = 500000
export const REQUIREMENTS_TEXT_ERROR = '需求正文超过单次处理上限 500000 字符，请按章节拆分后生成；不会截断正文'
export const REQUIREMENTS_PROTOCOL_MIB = 72 // 50 MiB base64 plus the JSON envelope.
export const REQUIREMENTS_EXPANDED_BYTES = 100 * 1024 * 1024
