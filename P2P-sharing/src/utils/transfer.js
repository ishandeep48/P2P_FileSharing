/**
 * transfer.js — wire format for chunked file transfers over the data channel.
 *
 * Every chunk is framed as: [uint32 index][uint32 CRC-32 checksum][payload].
 * The receiver verifies each chunk's checksum; corrupted chunks are NACKed and
 * the sender retransmits them (see useFileReceive / useFileTransfer).
 */

export const CHUNK_SIZE = 256 * 1024; // payload bytes per chunk
export const CHUNK_HEADER_SIZE = 8;   // [index: 4 bytes][checksum: 4 bytes]

// CRC-32 (IEEE 802.3) lookup table, built once at module load.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * CRC-32 checksum of a byte array.
 * @param {Uint8Array} bytes
 * @returns {number} unsigned 32-bit checksum
 */
export function checksum32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Frames a chunk payload with its index and checksum.
 * @param {number} index - zero-based chunk index (byte offset = index * CHUNK_SIZE)
 * @param {Uint8Array|ArrayBuffer} payload
 * @returns {ArrayBuffer} header + payload, ready for dataChannel.send()
 */
export function encodeChunk(index, payload) {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  const out = new Uint8Array(CHUNK_HEADER_SIZE + bytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, index);
  view.setUint32(4, checksum32(bytes));
  out.set(bytes, CHUNK_HEADER_SIZE);
  return out.buffer;
}

/**
 * Parses and verifies a received chunk frame.
 * @param {ArrayBuffer|ArrayBufferView} data
 * @returns {{ index: number, ok: boolean, payload: ArrayBuffer }|null}
 *          null when the frame is too small or malformed
 */
export function decodeChunk(data) {
  if (!data || typeof data.byteLength !== "number" || data.byteLength < CHUNK_HEADER_SIZE) {
    return null;
  }
  const view = new DataView(data);
  const index = view.getUint32(0);
  const storedChecksum = view.getUint32(4);
  const payload = data.slice(CHUNK_HEADER_SIZE);
  const ok = checksum32(new Uint8Array(payload)) === storedChecksum;
  return { index, ok, payload };
}