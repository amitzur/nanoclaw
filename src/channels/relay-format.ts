/**
 * Markdown → WhatsApp markup for the relay channel.
 *
 * A copy of the WhatsApp adapter's private formatter (`formatWhatsApp` in
 * whatsapp.ts), owned here so the relay doesn't depend on an export the
 * fork's `channels` branch doesn't have. Keep the two in step: a relayed chat
 * should read the same as a native one.
 *
 * Only the text comes back. Mentions ride in the text as `@<digits>`; the
 * router, which owns the WhatsApp connection, turns them into tags.
 */

// `@<5–15 digits>`, optional leading `+` (stripped so the text matches the jid).
const MENTION_RE = /(^|[^\w@+])@\+?(\d{5,15})(?!\d)/g;

interface TextSegment {
  content: string;
  isProtected: boolean;
}

/** Split text into code-block-protected and unprotected regions. */
function splitProtectedRegions(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const codeBlockRegex = /```[\s\S]*?```|`[^`\n]+`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = codeBlockRegex.exec(text)) !== null) {
    if (match.index > lastIndex) segments.push({ content: text.slice(lastIndex, match.index), isProtected: false });
    segments.push({ content: match[0], isProtected: true });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) segments.push({ content: text.slice(lastIndex), isProtected: false });
  return segments;
}

/** Apply WhatsApp-native formatting to an unprotected text segment. */
function transform(text: string): string {
  // Order matters: italic before bold to avoid **bold** → *bold* → _bold_
  text = text.replace(/(?<!\*)\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?!\*)/g, '_$1_');
  text = text.replace(/\*\*(?=[^\s*])([^*]+?)(?<=[^\s*])\*\*/g, '*$1*');
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '*$1*');
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
  text = text.replace(/^(-{3,}|\*{3,}|_{3,})$/gm, '');
  return text.replace(MENTION_RE, (_full, lead: string, digits: string) => `${lead}@${digits}`);
}

/** Claude's Markdown as WhatsApp markup; code spans and blocks pass through untouched. */
export function formatForWhatsApp(text: string): string {
  return splitProtectedRegions(text)
    .map(({ content, isProtected }) => (isProtected ? content : transform(content)))
    .join('');
}
