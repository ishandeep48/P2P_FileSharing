import { describe, it, expect } from 'vitest';
import {
  CHUNK_HEADER_SIZE,
  checksum32,
  encodeChunk,
  decodeChunk,
} from '../src/utils/transfer';

describe('transfer protocol (utils/transfer)', () => {
  describe('checksum32', () => {
    it('should return the same checksum for identical input', () => {
      expect(checksum32(new Uint8Array([1, 2, 3, 255, 0]))).toBe(
        checksum32(new Uint8Array([1, 2, 3, 255, 0]))
      );
    });

    it('should return different checksums for different input', () => {
      expect(checksum32(new Uint8Array([1, 2, 3]))).not.toBe(
        checksum32(new Uint8Array([1, 2, 4]))
      );
    });

    it('should match the known CRC-32 check value for "123456789" (0xCBF43926)', () => {
      const bytes = new TextEncoder().encode('123456789');
      expect(checksum32(bytes)).toBe(0xcbf43926);
    });

    it('should return 0 for empty input', () => {
      expect(checksum32(new Uint8Array(0))).toBe(0);
    });
  });

  describe('encodeChunk / decodeChunk', () => {
    it('should round-trip a chunk (index, checksum, payload)', () => {
      const payload = new Uint8Array([10, 20, 30, 40]);
      const framed = encodeChunk(7, payload);

      expect(framed.byteLength).toBe(CHUNK_HEADER_SIZE + payload.length);

      const decoded = decodeChunk(framed);
      expect(decoded.ok).toBe(true);
      expect(decoded.index).toBe(7);
      expect(new Uint8Array(decoded.payload)).toEqual(payload);
    });

    it('should place the index and checksum in the header', () => {
      const payload = new Uint8Array([1, 2, 3]);
      const view = new DataView(encodeChunk(3, payload));

      expect(view.getUint32(0)).toBe(3);
      expect(view.getUint32(4)).toBe(checksum32(payload));
    });

    it('should detect a corrupted payload byte', () => {
      const framed = encodeChunk(0, new Uint8Array([1, 2, 3, 4]));
      new Uint8Array(framed)[CHUNK_HEADER_SIZE] ^= 0xff; // flip a payload byte

      expect(decodeChunk(framed).ok).toBe(false);
    });

    it('should detect a corrupted stored checksum', () => {
      const framed = encodeChunk(0, new Uint8Array([1, 2, 3, 4]));
      new DataView(framed).setUint32(4, 12345);

      expect(decodeChunk(framed).ok).toBe(false);
    });

    it('should return null for frames smaller than the header', () => {
      expect(decodeChunk(new ArrayBuffer(4))).toBeNull();
    });

    it('should return null for non-buffer input', () => {
      expect(decodeChunk({})).toBeNull();
      expect(decodeChunk(null)).toBeNull();
      expect(decodeChunk(undefined)).toBeNull();
    });

    it('should accept ArrayBuffer payloads as well as Uint8Array', () => {
      const buffer = new Uint8Array([5, 6, 7]).buffer;
      const decoded = decodeChunk(encodeChunk(1, buffer));

      expect(decoded.ok).toBe(true);
      expect(decoded.index).toBe(1);
      expect(decoded.payload.byteLength).toBe(3);
    });
  });
});