import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useFileReceive from '../src/hooks/useFileReceive';
import { encodeChunk, CHUNK_HEADER_SIZE } from '../src/utils/transfer';

// Mock File System Access API
const mockShowSaveFilePicker = vi.fn();
const mockCreateWritable = vi.fn();
const mockClose = vi.fn();

global.window.showSaveFilePicker = mockShowSaveFilePicker;

// Builds a valid framed chunk: [index][checksum][zero-filled payload]
const framedChunk = (index, byteLength) =>
  encodeChunk(index, new Uint8Array(byteLength));

describe('useFileReceive Hook', () => {
  let config;
  let mockDataChannel;
  let mockWritableStream;

  beforeEach(() => {
    vi.clearAllMocks();

    // Create fresh mocks for each test
    mockDataChannel = {
      current: {
        readyState: 'open',
        send: vi.fn(),
        close: vi.fn(),
      },
    };

    mockWritableStream = {
      write: vi.fn().mockResolvedValue(undefined),
      close: mockClose.mockResolvedValue(undefined),
    };

    const setTransferCompletion = vi.fn();
    const setReceiverSpeed = vi.fn();
    const setAverageSpeed = vi.fn();
    const setShowApprove = vi.fn();
    const setIsReadyToDownload = vi.fn();

    config = {
      dataChannel: mockDataChannel,
      writableStream: { current: null },
      fileNameRef: { current: 'test.txt' },
      fileTypeRef: { current: 'text/plain' },
      fileSizeRef: { current: 1024 },
      metadataRef: { current: null },
      isMetaDataReceivedRef: { current: false },
      setTransferCompletion,
      setReceiverSpeed,
      setAverageSpeed,
      setShowApprove,
      setIsReadyToDownload,
      byteSentRef: { current: 0 },
      lastChunkTimeRef: { current: Date.now() },
      lastBytesReceivedRef: { current: 0 },
      lastUpdateTimeRef: { current: 0 },
      lastUpdateTransferRef: { current: 0 },
    };
  });

  describe('Initial Setup', () => {
    it('should return an object with handleMessage and askForLocation functions', () => {
      const { result } = renderHook(() => useFileReceive(config));

      expect(result.current).toHaveProperty('handleMessage');
      expect(result.current).toHaveProperty('askForLocation');
      expect(typeof result.current.handleMessage).toBe('function');
      expect(typeof result.current.askForLocation).toBe('function');
    });
  });

  describe('Metadata Handling', () => {
    it('should parse metadata and set file info refs', async () => {
      const metadata = JSON.stringify({
        fileName: 'test.txt',
        fileType: 'text/plain',
        fileSize: 1024,
      });

      const event = { data: metadata };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.metadataRef.current).toEqual({
        fileName: 'test.txt',
        fileType: 'text/plain',
        fileSize: 1024,
      });
      expect(config.fileNameRef.current).toBe('test.txt');
      expect(config.fileTypeRef.current).toBe('text/plain');
      expect(config.fileSizeRef.current).toBe(1024);
    });

    it('should set isMetaDataReceivedRef to true after parsing', async () => {
      const metadata = JSON.stringify({
        fileName: 'test.txt',
        fileType: 'text/plain',
        fileSize: 1024,
      });

      const event = { data: metadata };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.isMetaDataReceivedRef.current).toBe(true);
    });

    it('should reset progress tracking state on new metadata', async () => {
      const metadata = JSON.stringify({
        fileName: 'test.txt',
        fileType: 'text/plain',
        fileSize: 1024,
      });

      const event = { data: metadata };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.setTransferCompletion).toHaveBeenCalledWith(0);
      expect(config.setReceiverSpeed).toHaveBeenCalledWith(0);
    });

    it('should show approval dialog after metadata is received', async () => {
      const metadata = JSON.stringify({
        fileName: 'test.txt',
        fileType: 'text/plain',
        fileSize: 1024,
      });

      const event = { data: metadata };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.setShowApprove).toHaveBeenCalledWith(true);
    });

    it('should handle invalid JSON metadata gracefully', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      
      const event = { data: '{invalid json' };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(consoleWarnSpy).toHaveBeenCalledWith('Error parsing metadata:', expect.any(SyntaxError));
      
      consoleWarnSpy.mockRestore();
    });

    it('should not process non-string data as metadata', async () => {
      const event = { data: new ArrayBuffer(8) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      // Should not have parsed anything
      expect(config.setShowApprove).not.toHaveBeenCalled();
    });
  });

  describe('EOF Handling', () => {
    it('should close writable stream when EOF is received', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      mockWritableStream.close.mockClear();
      
      const { result } = renderHook(() => useFileReceive(config));

      // Deliver the file's only chunk first (fileSize 1024 < CHUNK_SIZE)
      await act(async () => {
        await result.current.handleMessage({ data: framedChunk(0, 8) });
      });
      
      const event = { data: '__EOF__' };
      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(mockClose).toHaveBeenCalled();
    });

    it('should send __EOF_ACK__ when EOF is received', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage({ data: framedChunk(0, 8) });
      });
      
      const event = { data: '__EOF__' };
      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(mockDataChannel.current.send).toHaveBeenCalledWith('__EOF_ACK__');
    });

    it('should set transfer completion to 100% on EOF', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage({ data: framedChunk(0, 8) });
      });
      
      const event = { data: '__EOF__' };
      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.setTransferCompletion).toHaveBeenCalledWith(100);
    });

    it('should reset state after EOF', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage({ data: framedChunk(0, 8) });
      });
      
      const event = { data: '__EOF__' };
      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.isMetaDataReceivedRef.current).toBe(false);
      expect(config.setIsReadyToDownload).toHaveBeenCalledWith(false);
      expect(config.setShowApprove).toHaveBeenCalledWith(false);
    });

    it('should send status false report after EOF', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage({ data: framedChunk(0, 8) });
      });
      
      const event = { data: '__EOF__' };
      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(mockDataChannel.current.send).toHaveBeenCalledWith(
        JSON.stringify({ status: false })
      );
    });
  });

  describe('File Data Receiving', () => {
    it('should write verified chunk payloads to writable stream', async () => {
      config.isMetaDataReceivedRef.current = true;
      mockWritableStream.write.mockClear();
      config.writableStream.current = mockWritableStream;
      
      const payload = new Uint8Array([1, 2, 3, 4, 5]);
      const event = { data: encodeChunk(0, payload) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(mockWritableStream.write).toHaveBeenCalledTimes(1);
      expect(new Uint8Array(mockWritableStream.write.mock.calls[0][0])).toEqual(payload);
    });

    it('should update byteSentRef with chunk payload size', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      const event = { data: framedChunk(0, 8) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.byteSentRef.current).toBe(8);
    });

    it('should update progress based on bytes received', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      const event = { data: framedChunk(0, 512) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      // Progress should be (512 / 1024) * 100 = 50%
      expect(config.setTransferCompletion).toHaveBeenCalledWith(50);
    });

    it('should calculate and update receiver speed', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      // Set initial time to ensure timeDelta > 0
      config.lastChunkTimeRef.current = Date.now() - 1000;
      
      const event = { data: framedChunk(0, 1024) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.setReceiverSpeed).toHaveBeenCalled();
    });

    it('should update lastChunkTimeRef after receiving chunk', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      const event = { data: framedChunk(0, 8) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.lastChunkTimeRef.current).toBeGreaterThan(0);
    });

    it('should handle Blob chunks (binaryType = "blob")', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      // A framed chunk delivered as a Blob (channel binaryType = "blob")
      const event = { data: new Blob([encodeChunk(0, new Uint8Array(16))]) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.byteSentRef.current).toBe(16);
    });
  });

  describe('Chunk Reliability (NACK / Retry)', () => {
    it('should NACK a corrupted chunk and not write it', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      mockWritableStream.write.mockClear();

      const framed = encodeChunk(0, new Uint8Array([1, 2, 3, 4]));
      new Uint8Array(framed)[CHUNK_HEADER_SIZE] ^= 0xff; // corrupt the payload

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage({ data: framed });
      });

      expect(mockDataChannel.current.send).toHaveBeenCalledWith(
        JSON.stringify({ nack: 0 })
      );
      expect(mockWritableStream.write).not.toHaveBeenCalled();
      expect(config.byteSentRef.current).toBe(0);
    });

    it('should stop retrying after 3 failed attempts and close the channel', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;

      const framed = encodeChunk(0, new Uint8Array([1, 2, 3, 4]));
      new Uint8Array(framed)[CHUNK_HEADER_SIZE] ^= 0xff;

      const { result } = renderHook(() => useFileReceive(config));

      // 3 NACKs are sent, the 4th failed attempt aborts the transfer
      for (let i = 0; i < 4; i++) {
        await act(async () => {
          await result.current.handleMessage({ data: framed });
        });
      }

      const nacks = mockDataChannel.current.send.mock.calls.filter(
        ([data]) => typeof data === 'string' && data.includes('"nack"')
      );
      expect(nacks.length).toBe(3);
      expect(mockDataChannel.current.close).toHaveBeenCalled();
    });

    it('should buffer out-of-order chunks and write them in order once the gap is filled', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      mockWritableStream.write.mockClear();

      const chunk0 = encodeChunk(0, new Uint8Array([10, 11]));
      const chunk1 = encodeChunk(1, new Uint8Array([20, 21]));

      const { result } = renderHook(() => useFileReceive(config));

      // Chunk 1 arrives first (retransmit of chunk 0 is on its way)
      await act(async () => {
        await result.current.handleMessage({ data: chunk1 });
      });
      expect(mockWritableStream.write).not.toHaveBeenCalled();

      // Chunk 0 arrives → both must be written, in order
      await act(async () => {
        await result.current.handleMessage({ data: chunk0 });
      });

      expect(mockWritableStream.write).toHaveBeenCalledTimes(2);
      expect(new Uint8Array(mockWritableStream.write.mock.calls[0][0])).toEqual(
        new Uint8Array([10, 11])
      );
      expect(new Uint8Array(mockWritableStream.write.mock.calls[1][0])).toEqual(
        new Uint8Array([20, 21])
      );
    });

    it('should ignore duplicate chunks', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      mockWritableStream.write.mockClear();

      const chunk0 = encodeChunk(0, new Uint8Array([1, 2]));

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage({ data: chunk0 });
        await result.current.handleMessage({ data: chunk0 }); // duplicate retransmit
      });

      expect(mockWritableStream.write).toHaveBeenCalledTimes(1);
    });

    it('should wait for missing chunks on EOF, then complete after the retransmit arrives', async () => {
      // 2-chunk file (fileSize = 2 * CHUNK_SIZE)
      config.fileSizeRef.current = 2 * 256 * 1024;
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      mockWritableStream.write.mockClear();

      const chunk0 = encodeChunk(0, new Uint8Array(8));
      const chunk1 = encodeChunk(1, new Uint8Array(8));

      const { result } = renderHook(() => useFileReceive(config));

      // Only chunk 1 arrives; chunk 0 is missing
      await act(async () => {
        await result.current.handleMessage({ data: chunk1 });
      });

      // EOF arrives early → NACK the gap, do NOT ACK yet
      await act(async () => {
        await result.current.handleMessage({ data: '__EOF__' });
      });
      expect(mockDataChannel.current.send).toHaveBeenCalledWith(
        JSON.stringify({ nack: 0 })
      );
      expect(mockDataChannel.current.send).not.toHaveBeenCalledWith('__EOF_ACK__');

      // Retransmitted chunk 0 arrives → flush buffer + finalize
      await act(async () => {
        await result.current.handleMessage({ data: chunk0 });
      });
      expect(mockWritableStream.write).toHaveBeenCalledTimes(2);
      expect(mockDataChannel.current.send).toHaveBeenCalledWith('__EOF_ACK__');
      expect(config.setTransferCompletion).toHaveBeenLastCalledWith(100);
    });
  });

  describe('Blob Fallback (Firefox / Safari)', () => {
    afterEach(() => {
      global.window.showSaveFilePicker = mockShowSaveFilePicker;
    });

    it('should signal ready without a save dialog when showSaveFilePicker is unavailable', async () => {
      delete global.window.showSaveFilePicker;

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.askForLocation();
      });

      expect(mockDataChannel.current.send).toHaveBeenCalledWith(
        JSON.stringify({ status: true })
      );
      expect(mockWritableStream.write).not.toHaveBeenCalled();
    });

    it('should download the buffered file as a Blob on EOF', async () => {
      delete global.window.showSaveFilePicker;

      global.URL.createObjectURL = vi.fn(() => 'blob:mock-url');
      global.URL.revokeObjectURL = vi.fn();
      const clickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => {});

      config.isMetaDataReceivedRef.current = true;

      const { result } = renderHook(() => useFileReceive(config));

      // Fallback mode: approve → buffer chunks in memory
      await act(async () => {
        await result.current.askForLocation();
      });

      await act(async () => {
        await result.current.handleMessage({
          data: encodeChunk(0, new Uint8Array([1, 2, 3])),
        });
      });

      // EOF → Blob download
      await act(async () => {
        await result.current.handleMessage({ data: '__EOF__' });
      });

      expect(global.URL.createObjectURL).toHaveBeenCalledTimes(1);
      const blob = global.URL.createObjectURL.mock.calls[0][0];
      expect(blob).toBeInstanceOf(Blob);
      expect(blob.size).toBe(3);
      expect(blob.type).toBe('text/plain');

      expect(clickSpy).toHaveBeenCalled();
      const anchor = clickSpy.mock.instances[0];
      expect(anchor.download).toBe('test.txt');

      clickSpy.mockRestore();
    });

    it('should reject files too large for the in-memory fallback', async () => {
      delete global.window.showSaveFilePicker;
      config.fileSizeRef.current = 2 * 1024 * 1024 * 1024; // 2 GB > 1 GB cap

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.askForLocation();
      });

      // Clean refusal: channel closed (sender fails with "Transfer failed"),
      // no ready-signal sent, fallback never enabled
      expect(mockDataChannel.current.close).toHaveBeenCalled();
      expect(mockDataChannel.current.send).not.toHaveBeenCalled();
      expect(config.setIsReadyToDownload).toHaveBeenCalledWith(false);
    });

    it('should reset the fallback buffer when a new transfer starts', async () => {
      delete global.window.showSaveFilePicker;

      global.URL.createObjectURL = vi.fn(() => 'blob:mock-url');
      global.URL.revokeObjectURL = vi.fn();
      const clickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(() => {});

      const { result } = renderHook(() => useFileReceive(config));

      // First fallback transfer: metadata → approve → one chunk, then
      // abandoned (no EOF). isMetaDataReceivedRef is cleared afterwards as
      // generateNewId() would on reconnect — the hook-local blob refs are not.
      const firstMetadata = JSON.stringify({
        fileName: 'first.txt',
        fileType: 'text/plain',
        fileSize: 3,
      });
      await act(async () => { await result.current.handleMessage({ data: firstMetadata }); });
      await act(async () => { await result.current.askForLocation(); });
      await act(async () => {
        await result.current.handleMessage({
          data: encodeChunk(0, new Uint8Array([9, 9, 9])),
        });
      });
      config.isMetaDataReceivedRef.current = false; // simulate generateNewId reset

      // New transfer starts on the same page (new metadata)
      const metadata = JSON.stringify({
        fileName: 'second.txt',
        fileType: 'text/plain',
        fileSize: 4,
      });
      await act(async () => { await result.current.handleMessage({ data: metadata }); });

      await act(async () => { await result.current.askForLocation(); });
      await act(async () => {
        await result.current.handleMessage({
          data: encodeChunk(0, new Uint8Array([1, 2, 3, 4])),
        });
      });
      await act(async () => { await result.current.handleMessage({ data: '__EOF__' }); });

      // Download must contain only the second file's 4 bytes, not 3 + 4
      const blob = global.URL.createObjectURL.mock.calls.at(-1)[0];
      expect(blob.size).toBe(4);

      clickSpy.mockRestore();
    });
  });

  describe('Save File Picker', () => {
    it('should trigger save file picker dialog when askForLocation is called', async () => {
      const mockFileHandle = {
        createWritable: mockCreateWritable.mockResolvedValue(mockWritableStream),
      };
      
      mockShowSaveFilePicker.mockResolvedValue(mockFileHandle);

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.askForLocation();
      });

      expect(mockShowSaveFilePicker).toHaveBeenCalledWith({
        suggestedName: 'test.txt',
        types: [
          {
            description: 'Received File',
            accept: { 'text/plain': ['.txt'] },
          },
        ],
      });
    });

    it('should create writable stream after file picker selection', async () => {
      const mockFileHandle = {
        createWritable: mockCreateWritable.mockResolvedValue(mockWritableStream),
      };
      
      mockShowSaveFilePicker.mockResolvedValue(mockFileHandle);

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.askForLocation();
      });

      expect(mockCreateWritable).toHaveBeenCalled();
    });

    it('should send status true report after creating writable stream', async () => {
      const mockFileHandle = {
        createWritable: mockCreateWritable.mockResolvedValue(mockWritableStream),
      };
      
      mockShowSaveFilePicker.mockResolvedValue(mockFileHandle);

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.askForLocation();
      });

      expect(mockDataChannel.current.send).toHaveBeenCalledWith(
        JSON.stringify({ status: true })
      );
    });

    it('should handle user cancellation of save dialog', async () => {
      mockShowSaveFilePicker.mockRejectedValue(new Error('User cancelled'));

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.askForLocation();
      });

      expect(config.setIsReadyToDownload).toHaveBeenCalledWith(false);
    });

    it('should send status false report on save dialog cancellation', async () => {
      mockShowSaveFilePicker.mockRejectedValue(new Error('User cancelled'));

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.askForLocation();
      });

      expect(mockDataChannel.current.send).toHaveBeenCalledWith(
        JSON.stringify({ status: false })
      );
    });

    it('should not send cancellation report if data channel is closed', async () => {
      mockShowSaveFilePicker.mockRejectedValue(new Error('User cancelled'));
      
      // Simulate closed data channel
      mockDataChannel.current.readyState = 'closed';

      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.askForLocation();
      });

      expect(mockDataChannel.current.send).not.toHaveBeenCalledWith(
        JSON.stringify({ status: false })
      );
    });
  });

  describe('Edge Cases', () => {
    it('should handle unknown data gracefully', async () => {
      const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      
      // Ensure metadata has been received and writableStream is null
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = null;
      
      // Data that doesn't match any condition (not string metadata, not EOF)
      const event = { data: new Uint8Array([1, 2, 3]) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(consoleWarnSpy).toHaveBeenCalledWith('Unknown data received or no writable stream available');
      
      consoleWarnSpy.mockRestore();
    });

    it('should handle empty file name in metadata', async () => {
      const metadata = JSON.stringify({
        fileName: '',
        fileType: 'text/plain',
        fileSize: 1024,
      });

      const event = { data: metadata };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      // Empty string is falsy, so it uses default 'received_file'
      expect(config.fileNameRef.current).toBe('received_file');
    });

    it('should handle missing file type in metadata', async () => {
      const metadata = JSON.stringify({
        fileName: 'test.txt',
        fileSize: 1024,
      });

      const event = { data: metadata };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.fileTypeRef.current).toBe('text/plain'); // Default value
    });

    it('should handle missing file size in metadata', async () => {
      const metadata = JSON.stringify({
        fileName: 'test.txt',
        fileType: 'text/plain',
      });

      const event = { data: metadata };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      expect(config.fileSizeRef.current).toBeUndefined();
    });

    it('should handle chunk with no size or byteLength property', async () => {
      config.isMetaDataReceivedRef.current = true;
      
      const event = { data: {} }; // No size or byteLength
      
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event);
      });

      // Should not crash, just add 0 to byteSentRef
      expect(config.byteSentRef.current).toBe(0);
    });

    it('should handle writable stream write errors', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      mockWritableStream.write.mockRejectedValue(new Error('Write failed'));
      
      const chunk = new ArrayBuffer(8);
      Object.defineProperty(chunk, 'byteLength', { value: 8 });
      
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      
      const event = { data: chunk };
      const { result } = renderHook(() => useFileReceive(config));

      // The hook catches errors internally, so we need to handle the promise rejection
      await act(async () => {
        try {
          await result.current.handleMessage(event);
        } catch (e) {
          // Expected - error is caught and logged by hook
        }
      });

      expect(consoleErrorSpy).toHaveBeenCalledWith('Error writing chunk to stream:', expect.any(Error));
      
      consoleErrorSpy.mockRestore();
    });
  });

  describe('Speed Calculation Throttling', () => {
    it('should only update speed every 500ms', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      // Set lastUpdateTimeRef to current time so first chunk doesn't trigger update
      config.lastUpdateTimeRef.current = Date.now();
      
      const event1 = { data: framedChunk(0, 1024) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event1);
      });

      // First chunk should not update speed (within 500ms window)
      expect(config.setReceiverSpeed).not.toHaveBeenCalled();

      // Wait for 500ms to pass
      vi.useFakeTimers();
      
      const event2 = { data: framedChunk(1, 1024) };
      
      await act(async () => {
        vi.advanceTimersByTime(600); // Advance 600ms
        await result.current.handleMessage(event2);
      });

      // Second chunk should update speed (after 500ms window)
      expect(config.setReceiverSpeed).toHaveBeenCalled();
      
      vi.useRealTimers();
    });
  });

  describe('Progress Update', () => {
    it('should update progress for each chunk received', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      
      const event1 = { data: framedChunk(0, 256) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event1);
      });

      // Progress should be (256 / 1024) * 100 = 25%
      expect(config.setTransferCompletion).toHaveBeenCalledWith(25);
    });

    it('should accumulate progress across multiple chunks', async () => {
      config.isMetaDataReceivedRef.current = true;
      config.writableStream.current = mockWritableStream;
      config.lastUpdateTransferRef.current = 0; // Reset throttle for test
      
      const event1 = { data: framedChunk(0, 256) };
      const { result } = renderHook(() => useFileReceive(config));

      await act(async () => {
        await result.current.handleMessage(event1);
      });

      // Second chunk - total should be (512 / 1024) * 100 = 50%
      config.lastUpdateTransferRef.current = 0; // Reset throttle for second update
      await act(async () => {
        await result.current.handleMessage({ data: framedChunk(1, 256) });
      });

      expect(config.setTransferCompletion).toHaveBeenCalledWith(50);
    });
  });
});
