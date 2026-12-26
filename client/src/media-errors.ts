/*
 * @raylay-io/client — Ошибки доступа к устройствам
 * Браузеры бросают разные DOMException с разными именами; приложению нужен
 * небольшой стабильный перечень причин, на которые оно по-разному реагирует.
 */

/** Стабильная причина отказа при захвате микрофона или камеры. */
export type MediaErrorCode =
  /** Пользователь запретил доступ, либо страница не в защищённом контексте. */
  | 'permission_denied'
  /** Подходящего устройства нет. */
  | 'device_not_found'
  /** Устройство занято другим приложением или вкладкой. */
  | 'device_in_use'
  /** Захват прерван (устройство отключили, вкладку закрыли). */
  | 'aborted'
  /** Некорректные ограничения запроса. */
  | 'invalid_constraints'
  /** Окружение не поддерживает захват медиа (нет `mediaDevices`). */
  | 'unsupported'
  /** Причина не распознана. */
  | 'unknown'

const CODE_BY_NAME: Record<string, MediaErrorCode> = {
  NotAllowedError: 'permission_denied',
  PermissionDeniedError: 'permission_denied',
  SecurityError: 'permission_denied',
  NotFoundError: 'device_not_found',
  DevicesNotFoundError: 'device_not_found',
  OverconstrainedError: 'device_not_found',
  ConstraintNotSatisfiedError: 'device_not_found',
  NotReadableError: 'device_in_use',
  TrackStartError: 'device_in_use',
  AbortError: 'aborted',
  TypeError: 'invalid_constraints',
}

const MESSAGE_BY_CODE: Record<MediaErrorCode, string> = {
  permission_denied: 'Доступ к устройству запрещён',
  device_not_found: 'Подходящее устройство не найдено',
  device_in_use: 'Устройство занято другим приложением',
  aborted: 'Захват устройства прерван',
  invalid_constraints: 'Некорректные параметры захвата',
  unsupported: 'Окружение не поддерживает захват медиа',
  unknown: 'Не удалось получить доступ к устройству',
}

/** Ошибка захвата медиа с распознанной причиной. */
export class MediaDeviceError extends Error {
  readonly code: MediaErrorCode
  override readonly cause?: unknown

  constructor(code: MediaErrorCode, message?: string, cause?: unknown) {
    super(message ?? MESSAGE_BY_CODE[code])
    this.name = 'MediaDeviceError'
    this.code = code
    this.cause = cause
  }
}

/**
 * Привести произвольную ошибку захвата к `MediaDeviceError` с известным кодом.
 * Уже нормализованная ошибка возвращается как есть.
 */
export function normalizeMediaError(error: unknown): MediaDeviceError {
  if (error instanceof MediaDeviceError) {
    return error
  }

  const name = typeof error === 'object' && error !== null && 'name' in error
    ? String((error as { name: unknown }).name)
    : ''
  const code = CODE_BY_NAME[name] ?? 'unknown'
  const message = typeof error === 'object' && error !== null && 'message' in error
    ? String((error as { message: unknown }).message)
    : undefined

  return new MediaDeviceError(code, message || undefined, error)
}

/** Доступен ли в текущем окружении захват медиа. */
export function isMediaCaptureSupported(): boolean {
  return typeof navigator !== 'undefined'
    && typeof navigator.mediaDevices?.getUserMedia === 'function'
}
