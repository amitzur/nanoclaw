import { describe, expect, it } from 'vitest';

import { formatForWhatsApp } from './relay-format.js';

describe('relay formatForWhatsApp', () => {
  it('turns Markdown into WhatsApp markup', () => {
    expect(formatForWhatsApp('Hi **Dana**, *really*')).toBe('Hi *Dana*, _really_');
    expect(formatForWhatsApp('## Plan\n---\nsee [docs](https://x.y)')).toBe('*Plan*\n\nsee docs (https://x.y)');
  });

  it('leaves code alone', () => {
    expect(formatForWhatsApp('run `**x**` then\n```\n**y** @+972501234567\n```')).toBe(
      'run `**x**` then\n```\n**y** @+972501234567\n```',
    );
  });

  it('normalizes phone mentions to bare digits', () => {
    expect(formatForWhatsApp('ping @+972501234567 and @12345')).toBe('ping @972501234567 and @12345');
    expect(formatForWhatsApp('mail a@1234567')).toBe('mail a@1234567');
  });
});
