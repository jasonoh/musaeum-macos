/**
 * A request-derived value made safe for a log line: control characters
 * (C0, DEL, C1) and the Unicode line/paragraph separators become `\uXXXX`
 * (CR and LF as `\r` and `\n`), so a client cannot end the line and forge one
 * of its own (Sonar tssecurity:S5145). Tested by `log-safe.test.ts`.
 */
export function forLog(value: string | undefined): string {
  if (value === undefined) return '(none)'
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => {
    if (c === '\r') return '\\r'
    if (c === '\n') return '\\n'
    return `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  })
}
