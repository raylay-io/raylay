import type { EdgeConnectionInfoPayload } from './edge-session.js'

const MAX_JSON_BYTES = 131072
const MAX_ENCODED_BYTES = 32768
const PREFIX_V2 = 'r2.'
const PREFIX_V3 = 'r3.'

type CompactTupleV3 = [
  0 | 1,
  string,
  Array<[string, string | null, number | null]>,
  Record<string, unknown>?,
]

function stripRedundantSdpLines(sdp: string): string {
  // Нормализуем CRLF -> LF (восстанавливаем на декодировании без изменения однострочных SDP).
  return sdp.replace(/\r\n/g, '\n')
}

function restoreSdpLines(sdp: string): string {
  return sdp.includes('\n') ? sdp.replace(/\r?\n/g, '\r\n') : sdp
}

function encodeBase64Url(bytes: Uint8Array): string {
  return base64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function decodeBase64Url(str: string): Uint8Array<ArrayBuffer> {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(padded)
  const out = new Uint8Array(new ArrayBuffer(raw.length))

  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i)
  }

  return out
}

/** Проверяем данные до передачи браузеру; неизвестные версии не угадываем. */
function validate(value: unknown): EdgeConnectionInfoPayload {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid connection info')
  }
  const info = value as Partial<EdgeConnectionInfoPayload>
  if (info.version !== 1 || (info.type !== 'offer' && info.type !== 'answer') ||
      info.sdp?.type !== info.type || typeof info.sdp.sdp !== 'string' ||
      !Array.isArray(info.iceCandidates) || info.iceCandidates.length > 128 ||
      info.iceCandidates.some(candidate => !candidate || typeof candidate.candidate !== 'string')) {
    throw new Error('Invalid connection info schema')
  }

  return info as EdgeConnectionInfoPayload
}

function base64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
}

/** Ограничиваем распаковку потоково, чтобы короткий QR не создавал огромный JSON. */
async function readBounded(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let length = 0

  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) {
        break
      }
      length += chunk.value.byteLength
      if (length > MAX_JSON_BYTES) {
        throw new Error('Connection info exceeds size limit')
      }
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel()
  }

  const result = new Uint8Array(length)
  let offset = 0

  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }

  return result
}

/** Компактный кортеж + deflate-raw; SDP сохраняется без потерь, дубли ICE не пишутся. */
export async function encodeCompactConnectionInfo(info: EdgeConnectionInfoPayload, maxBytes = 2500): Promise<string> {
  validate(info)
  const candidates = info.iceCandidates
    .filter(candidate => !info.sdp.sdp?.includes(candidate.candidate ?? ''))
    .map(c => [c.candidate ?? '', c.sdpMid ?? null, c.sdpMLineIndex ?? null] as [string, string | null, number | null])
  const hasMetadata = Boolean(info.metadata && Object.keys(info.metadata).length > 0)
  const tuple: CompactTupleV3 = hasMetadata
    ? [info.type === 'offer' ? 0 : 1, stripRedundantSdpLines(info.sdp.sdp ?? ''), candidates, info.metadata]
    : [info.type === 'offer' ? 0 : 1, stripRedundantSdpLines(info.sdp.sdp ?? ''), candidates]
  const bytes = new TextEncoder().encode(JSON.stringify(tuple))
  if (bytes.length > MAX_JSON_BYTES) {
    throw new Error('Connection info exceeds size limit')
  }
  const compressed = await readBounded(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw')))
  const result = PREFIX_V3 + encodeBase64Url(compressed)
  if (result.length > Math.min(maxBytes, MAX_ENCODED_BYTES)) {
    throw new Error('Connection info does not fit the QR size limit')
  }

  return result
}

/** Принимаем форматы r3 (deflate-raw кортеж), r2 (deflate JSON) и legacy base64 JSON. */
export async function decodeConnectionInfo(encoded: string): Promise<EdgeConnectionInfoPayload> {
  if (encoded.length > MAX_ENCODED_BYTES) {
    throw new Error('Connection info exceeds size limit')
  }

  try {
    if (encoded.startsWith(PREFIX_V3)) {
      const bytes = decodeBase64Url(encoded.slice(PREFIX_V3.length))
      const decoded = await readBounded(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')))
      const json = new TextDecoder('utf-8', { fatal: true }).decode(decoded)
      if (json.length > MAX_JSON_BYTES) {
        throw new Error('Connection info exceeds size limit')
      }
      const parsed = JSON.parse(json) as unknown
      if (!Array.isArray(parsed) || parsed.length < 3) {
        throw new Error('Invalid compact connection info')
      }
      const [typeCode, sdpStr, rawCandidates, metadata] = parsed as CompactTupleV3
      if ((typeCode !== 0 && typeCode !== 1) || typeof sdpStr !== 'string' || !Array.isArray(rawCandidates)) {
        throw new Error('Invalid compact connection info')
      }
      const type = typeCode === 0 ? 'offer' : 'answer'
      const iceCandidates: RTCIceCandidateInit[] = rawCandidates.map((entry) => {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string') {
          throw new Error('Invalid ICE candidate')
        }
        const c: RTCIceCandidateInit = { candidate: entry[0] }
        if (entry[1] != null) {
          c.sdpMid = entry[1]
        }
        if (entry[2] != null) {
          c.sdpMLineIndex = entry[2]
        }

        return c
      })
      const payload: EdgeConnectionInfoPayload = {
        version: 1,
        type,
        sdp: { type, sdp: restoreSdpLines(sdpStr) },
        iceCandidates,
        ...(metadata && typeof metadata === 'object' ? { metadata } : {}),
      }

      return validate(payload)
    }
    let json: string
    if (encoded.startsWith(PREFIX_V2)) {
      const bytes = decodeBase64Url(encoded.slice(PREFIX_V2.length))
      const decoded = await readBounded(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate')))
      json = new TextDecoder('utf-8', { fatal: true }).decode(decoded)
    } else {
      // Старый код использовал btoa(JSON.stringify), то есть Latin-1.
      json = atob(encoded)
    }
    if (json.length > MAX_JSON_BYTES) {
      throw new Error('Connection info exceeds size limit')
    }

    return validate(JSON.parse(json))
  } catch (error) {
    throw new Error(`Invalid connection info: ${error instanceof Error ? error.message : String(error)}`)
  }
}
