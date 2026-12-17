import { describe, expect, it, vi } from 'vitest';

import { resolveTypingJid } from './whatsapp.js';

describe('resolveTypingJid', () => {
  it("sends a DM's typing to the contact's LID", async () => {
    const lookup = vi.fn(async () => '1234567890@lid');
    expect(await resolveTypingJid('15551234567@s.whatsapp.net', lookup)).toBe('1234567890@lid');
    expect(lookup).toHaveBeenCalledWith('15551234567@s.whatsapp.net');
  });

  it('falls back to the phone JID when no LID is known', async () => {
    expect(await resolveTypingJid('15551234567@s.whatsapp.net', async () => null)).toBe('15551234567@s.whatsapp.net');
  });

  it('leaves group and LID addresses alone without a lookup', async () => {
    const lookup = vi.fn(async () => '1234567890@lid');
    expect(await resolveTypingJid('120363000000000000@g.us', lookup)).toBe('120363000000000000@g.us');
    expect(await resolveTypingJid('1234567890@lid', lookup)).toBe('1234567890@lid');
    expect(lookup).not.toHaveBeenCalled();
  });
});
