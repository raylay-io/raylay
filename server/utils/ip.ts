/**
 * Нормализует IPv4-mapped IPv6-адрес (`::ffff:a.b.c.d`) в чистый IPv4.
 * При бинде на `::` Bun/Node отдают IPv4-клиента именно в такой форме,
 * иначе разбор dotted-quad не сработает и allowlist отрежет всех.
 * @param ip адрес как его вернул сокет или доверенный заголовок
 * @returns IPv4-адрес или исходную строку, если это не mapped-форма
 */
export function normalizeIp(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip)

  return mapped ? mapped[1] : ip
}
