function normalizeLines(value: string): string {
  return value.replace(/\r\n?/gu, '\n')
}

// Treat authored prose as text, not Markdown or MDX. Encoding punctuation also protects table cells.
export function markdownText(value: string): string {
  return normalizeLines(value)
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[!-/:-@\x5b-\x60\x7b-\x7e]/gu, (character) => '&#' + character.charCodeAt(0) + ';')
}

// A literal must retain whitespace in selectors, paths and serialized options.
export function markdownLiteral(value: string): string {
  const visible = value.replace(/ {2,}|[^\S ]/gu, (whitespace) =>
    Array.from(
      whitespace,
      (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'),
    ).join(''),
  )
  return markdownText(visible)
}

export function markdownExample(value: string): string {
  const text = normalizeLines(value)
  let size = 3
  for (const match of text.matchAll(/`+/gu)) size = Math.max(size, match[0].length + 1)
  const fence = '`'.repeat(size)
  return fence + 'text\n' + text + '\n' + fence
}
