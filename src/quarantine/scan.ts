/**
 * Lexical masks: `mask[i]` is 1 when character `i` is inside a comment, string, template
 * text or regular expression literal, and 0 when it is code. Editors only match test
 * declarations at code positions, so a `test('x')` inside a comment or string is never edited.
 */

const WORD = /[\p{ID_Continue}$]/u;
/** Keywords after which a `/` starts a regular expression literal rather than a division. */
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'void', 'yield', 'await', 'delete', 'throw', 'new', 'instanceof']);
const REGEX_AFTER_PUNCT = new Set('(,=:[!&|?{};+-*%<>~^');

/** Masks a JavaScript or TypeScript file. Strings end at a line break, so one bad quote affects one line. */
export function jsMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  const templates: number[] = [];
  let depth = 0;
  let prev = '';
  let i = 0;
  const skip = (end: number): void => {
    mask.fill(1, i, end);
    i = end;
  };
  while (i < text.length) {
    const c = text[i] ?? '';
    const next = text[i + 1];
    if (c === '/' && next === '/') skip(lineEnd(text, i));
    else if (c === '/' && next === '*') skip(blockEnd(text, i));
    else if (c === '"' || c === "'") {
      skip(quotedEnd(text, i, c));
      prev = 'a';
    } else if (c === '`' || (c === '}' && templates.at(-1) === depth)) {
      if (c === '}') templates.pop();
      const end = templateEnd(text, i + 1);
      if (text.startsWith('${', end - 2)) templates.push(depth);
      skip(end);
      prev = 'a';
    } else if (c === '/' && (prev === '' || REGEX_AFTER_PUNCT.has(prev) || REGEX_AFTER_WORD.has(prev))) {
      const end = regexEnd(text, i);
      if (end === undefined) {
        prev = c;
        i++;
      } else {
        skip(end);
        prev = 'a';
      }
    } else if (WORD.test(c)) {
      const start = i;
      while (i < text.length && WORD.test(text[i] ?? '')) i++;
      prev = text.slice(start, i);
    } else {
      if (c === '{') depth++;
      else if (c === '}') depth--;
      if (!/\s/.test(c)) prev = c;
      i++;
    }
  }
  return mask;
}

/** Masks a Go file: comments, interpreted strings, runes and raw strings. */
export function goMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    let end: number | undefined;
    if (c === '/' && next === '/') end = lineEnd(text, i);
    else if (c === '/' && next === '*') end = blockEnd(text, i);
    else if (c === '"' || c === "'") end = quotedEnd(text, i, c);
    else if (c === '`') {
      const close = text.indexOf('`', i + 1);
      end = close === -1 ? text.length : close + 1;
    }
    if (end === undefined) {
      i++;
    } else {
      mask.fill(1, i, end);
      i = end;
    }
  }
  return mask;
}

/**
 * Masks a Python file: `#` comments and string literals, triple-quoted ones included (string
 * prefixes such as `r`, `b` or `f` stay code). A one-quote string ends at a line break unless
 * the break is escaped, so one bad quote affects one line.
 */
export function pyMask(text: string): Uint8Array {
  const mask = new Uint8Array(text.length);
  let i = 0;
  while (i < text.length) {
    const c = text[i] ?? '';
    let end: number | undefined;
    if (c === '#') end = lineEnd(text, i);
    else if (c === '"' || c === "'") end = text.startsWith(c.repeat(3), i) ? tripleEnd(text, i, c) : pyQuotedEnd(text, i, c);
    if (end === undefined) {
      i++;
    } else {
      mask.fill(1, i, end);
      i = end;
    }
  }
  return mask;
}

/** End of a one-quote Python string after its closing quote; an escaped CRLF or LF continues it. */
function pyQuotedEnd(text: string, from: number, quote: string): number {
  for (let i = from + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i += text.startsWith('\r\n', i + 1) ? 2 : 1;
    else if (c === quote) return i + 1;
    else if (c === '\n' || c === '\r') return i;
  }
  return text.length;
}

/** End of a triple-quoted Python string after its closing quotes, or the text length. */
function tripleEnd(text: string, from: number, quote: string): number {
  const close = quote.repeat(3);
  for (let i = from + 3; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text.startsWith(close, i)) return i + 3;
  }
  return text.length;
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf('\n', from);
  return end === -1 ? text.length : end;
}

function blockEnd(text: string, from: number): number {
  const end = text.indexOf('*/', from + 2);
  return end === -1 ? text.length : end + 2;
}

/** End of a quoted string after its closing quote; an unclosed string ends at the line break. */
export function quotedEnd(text: string, from: number, quote: string): number {
  for (let i = from + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === quote) return i + 1;
    else if (c === '\n') return i;
  }
  return text.length;
}

/** End of template text starting at `from`: just after the closing backtick or after `${`. */
function templateEnd(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === '`') return i + 1;
    else if (c === '$' && text[i + 1] === '{') return i + 2;
  }
  return text.length;
}

/** End of a regular expression literal with its flags, or undefined when the line ends first. */
function regexEnd(text: string, from: number): number | undefined {
  let inClass = false;
  for (let i = from + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\n' || c === '\r') return undefined;
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      let end = i + 1;
      while (end < text.length && /[a-z]/.test(text[end] ?? '')) end++;
      return end;
    }
  }
  return undefined;
}
