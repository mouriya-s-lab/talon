/**
 * Mattermost-flavored Markdown helpers.
 *
 * Mattermost renders Markdown natively (CommonMark-ish), so the formatter is
 * essentially passthrough. The one transformation we apply is escaping plain-
 * text `@username` patterns so an agent reply doesn't accidentally page real
 * users. The escape skips code blocks, inline code, autolinks and email-like
 * patterns to avoid breaking rendering.
 */

/**
 * Escape `@word` mentions outside of code regions.
 *
 * Strategy: split on fenced code blocks (```...```) and inline code (`...`),
 * apply the escape only to the prose segments, recombine. Words preceded by
 * a non-word character (or BOL) and not embedded in an email-like pattern
 * are wrapped in backticks: `@alice` → `` `@alice` ``.
 *
 * The escape is intentionally conservative — we'd rather render a mention
 * literally than fail to escape one and ping a stranger.
 */
export function markdownToMattermost(markdown: string): string {
  return splitProse(markdown)
    .map((segment) => (segment.isCode ? segment.text : escapeMentions(segment.text)))
    .join('');
}

interface Segment {
  readonly text: string;
  readonly isCode: boolean;
}

/**
 * Split input into alternating prose / code segments.
 * Fenced blocks (```...```) and inline code (`...`) become `isCode: true`
 * and are passed through verbatim.
 */
function splitProse(input: string): readonly Segment[] {
  const segments: Segment[] = [];
  // Match fenced blocks (greedy, multiline) first, then inline code.
  // Backtick spans inside fenced blocks are intentionally ignored because
  // the outer fence already opted out of escaping.
  const re = /(```[\s\S]*?```|`[^`\n]*`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: input.slice(lastIndex, match.index), isCode: false });
    }
    segments.push({ text: match[0], isCode: true });
    lastIndex = re.lastIndex;
  }
  if (lastIndex < input.length) {
    segments.push({ text: input.slice(lastIndex), isCode: false });
  }
  return segments;
}

/**
 * Escape `@word` patterns in a prose segment.
 *
 * Rules:
 * - The `@` must be at start-of-string or preceded by whitespace / a
 *   non-word, non-`@` char (so `email@host` and `a@b` don't match).
 * - The word that follows must start with a letter and continue with
 *   letters / digits / underscores / dots / hyphens (Mattermost-username-ish).
 * - Wrap matched `@word` with backticks. If the username is already inside
 *   backticks (caught upstream by `splitProse`), this function never sees it.
 */
function escapeMentions(prose: string): string {
  return prose.replace(/(^|[^\w@])@([a-zA-Z][\w.-]*)/g, (_, before: string, name: string) => {
    return `${before}\`@${name}\``;
  });
}
