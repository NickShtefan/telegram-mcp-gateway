import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import '../clientPool.js';

describe('MTProto cipher backend', () => {
  it('encrypts MTProto packets without the prebuilt native binary that teleproto could load', () => {
    expect(process.env.CIFRANTE_NATIVE).toBe('0');
    // The cifrante module teleproto itself requires, not another build of it.
    const fromTeleproto = createRequire(createRequire(import.meta.url).resolve('teleproto'));
    const { aes } = fromTeleproto('cifrante') as typeof import('cifrante');
    // AES-IGE reports "native" only when it runs in the binary.
    const ige = aes.ige(Buffer.alloc(32, 1));
    try {
      expect(ige.backend).toBe('wasm');
      const plain = Buffer.alloc(32, 3);
      const iv = Buffer.alloc(32, 4);
      expect(Buffer.from(ige.decryptSync(ige.encryptSync(plain, { iv }), { iv }))).toEqual(plain);
    } finally {
      ige.dispose();
    }
  });
});
