/**
 * The relay channel's single reach-in is its self-registration import in the
 * `src/channels/index.ts` barrel. Importing the real barrel (and only it)
 * proves the channel registers at host boot; drop the import and this goes red.
 */
import { describe, expect, it } from 'vitest';

import { getRegisteredChannelNames } from './channel-registry.js';
import './index.js';

describe('relay channel registration', () => {
  it('registers relay via the channel barrel', () => {
    expect(getRegisteredChannelNames()).toContain('relay');
  });
});
