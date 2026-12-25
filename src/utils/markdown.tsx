import { Fragment, type ReactNode } from 'react';

/**
 * Minimal, safe Markdown for Gemini prose (the coach summary on Profile
 * and the coach chat replies). The model writes `**bold**` for figures
 * (e.g. "**1.94 to 1.80**"), which used to render literally with visible
 * asterisks.
 *
 * Supported: **bold**, *italic*, _italic_, `code`, [text](https://…),
 * headings (#/##/###), unordered (-, *, +) and ordered (1.) lists, and
 * paragraphs. Everything else renders literally, and an unmatched marker
 * stays literal text — so a summary cut mid-bold by the two-sentence
 * preview never breaks the layout.
 *
 * Safe by construction: text is rendered as React nodes, never via
 * dangerouslySetInnerHTML, so HTML in the model output is escaped, not
 * executed; links only render for http(s) URLs.
 */

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
}

/** Parse one line's inline formatting into React nodes. */
function parseInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let key = 0;
  let plain = '';
  const flushPlain = () => {
    if (plain) {
      nodes.push(<Fragment key={`${keyPrefix}-t${key++}`}>{plain}</Fragment>);
      plain = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : undefined;

    // Inline code: `...` (no boundary rule — backticks are unambiguous).
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end !== -1 && end > i + 1 && !text.slice(i + 1, end).includes('\n')) {
        flushPlain();
        nodes.push(
          <code
            key={`${keyPrefix}-c${key++}`}
            className="px-1 py-0.5 rounded bg-black/5 font-mono text-[0.9em]"
          >
            {text.slice(i + 1, end)}
          </code>,
        );
        i = end + 1;
        continue;
      }
    }

    // Bold: **...** — opening marker must not follow a word character.
    if (ch === '*' && text[i + 1] === '*' && !isWordChar(prev)) {
      const end = text.indexOf('**', i + 2);
      if (
        end !== -1 &&
        end > i + 2 &&
        !text.slice(i + 2, end).includes('\n') &&
        !text.slice(i + 2, end).includes('*')
      ) {
        const next = text[end + 2];
        if (!isWordChar(next)) {
          flushPlain();
          nodes.push(
            <strong key={`${keyPrefix}-b${key++}`}>{text.slice(i + 2, end)}</strong>,
          );
          i = end + 2;
          continue;
        }
      }
    }

    // Link: [text](https://…) — http(s) only; anything else stays literal.
    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (
        closeBracket !== -1 &&
        text[closeBracket + 1] === '(' &&
        closeBracket > i + 1
      ) {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen !== -1) {
          const url = text.slice(closeBracket + 2, closeParen);
          if (/^https?:\/\/\S+$/.test(url)) {
            flushPlain();
            nodes.push(
              <a
                key={`${keyPrefix}-l${key++}`}
                href={url}
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                {text.slice(i + 1, closeBracket)}
              </a>,
            );
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Italic: *...* or _..._ — markers must sit on word boundaries, so
    // "2*3" or "some_variable" never becomes emphasis.
    if ((ch === '*' || ch === '_') && !isWordChar(prev)) {
      const end = text.indexOf(ch, i + 1);
      if (
        end !== -1 &&
        end > i + 1 &&
        !text.slice(i + 1, end).includes('\n') &&
        !text.slice(i + 1, end).includes(ch) &&
        !isWordChar(text[end + 1])
      ) {
        flushPlain();
        nodes.push(<em key={`${keyPrefix}-i${key++}`}>{text.slice(i + 1, end)}</em>);
        i = end + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }
  flushPlain();
  return nodes;
}

function renderBlock(block: string, index: number): ReactNode {
  const key = `md-${index}`;
  const lines = block.split('\n');

  const heading = lines.length === 1 ? block.match(/^(#{1,3})\s+(.*)$/) : null;
  if (heading) {
    return (
      <p key={key} className="font-semibold">
        {parseInline(heading[2], `${key}-h`)}
      </p>
    );
  }

  if (lines.every((l) => /^[-*+]\s+\S/.test(l))) {
    return (
      <ul key={key} className="list-disc pl-5 space-y-1">
        {lines.map((l, li) => (
          <li key={`${key}-li${li}`}>
            {parseInline(l.replace(/^[-*+]\s+/, ''), `${key}-li${li}`)}
          </li>
        ))}
      </ul>
    );
  }

  if (lines.every((l) => /^\d+[.)]\s+\S/.test(l))) {
    return (
      <ol key={key} className="list-decimal pl-5 space-y-1">
        {lines.map((l, li) => (
          <li key={`${key}-li${li}`}>
            {parseInline(l.replace(/^\d+[.)]\s+/, ''), `${key}-li${li}`)}
          </li>
        ))}
      </ol>
    );
  }

  // Plain paragraph: single newlines become line breaks.
  return (
    <p key={key}>
      {lines.map((l, li) => (
        <Fragment key={`${key}-l${li}`}>
          {li > 0 && <br />}
          {parseInline(l, `${key}-l${li}`)}
        </Fragment>
      ))}
    </p>
  );
}

export function MarkdownText({
  text,
  className,
}: {
  text: string;
  className?: string;
}) {
  const blocks = text
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter(Boolean);
  if (blocks.length === 0) return null;
  return (
    <div className={className}>
      <div className="space-y-2">{blocks.map((b, i) => renderBlock(b, i))}</div>
    </div>
  );
}
