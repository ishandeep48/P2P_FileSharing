import { useCallback, useRef } from "react";
import { PROGRESS_POLL_INTERVAL } from "../context/P2PContext";
import { CHUNK_SIZE, encodeChunk } from "../utils/transfer";

/**
 * useFileTransfer - Encapsulates WebRTC file upload logic with chunking, throttling, and progress tracking.
 * 
 * This hook extracts the entire `uploadFile()` function from App.jsx, including:
 * - File stream reading and 256KB chunking
 * - Buffer management (15MB MAX_BUFFERED_AMOUNT throttling)
 * - Progress percentage calculation (throttled to configurable interval)
 * - Speed calculation in Mbps (throttled to PROGRESS_POLL_INTERVAL)
 * - Metadata sending and EOF signaling
 * 
 * @param {Object} config - All dependencies from App.jsx that this hook needs
 * @param {React.RefObject} config.dataChannel - Ref to the RTCDataChannel instance
 * @param {Function} config.setTransferCompletion - State setter for upload progress (0-100)
 * @param {Function} config.setSpeed - State setter for current transfer speed (MB/s)
 * @param {React.RefObject} config.byteSentRef - Ref tracking total bytes sent
 * @param {React.RefObject} config.lastSenderChunkTimeRef - Ref for last chunk timestamp
 * @param {React.RefObject} config.lastSenderBytesSentRef - Ref for last byte count snapshot
 * @param {React.RefObject} config.lastUpdateTimeRef - Ref for speed update throttle
 * @param {React.RefObject} config.lastUpdateTransferRef - Ref for progress update throttle
 * @param {React.RefObject} config.canSendData - Ref indicating if data channel is ready
 * @param {React.RefObject} config.fileSizeRef - Ref storing total file size
 * @param {Function} [config.logConnectionType] - Optional callback to log connection type at transfer start
 * @param {React.RefObject} [config.retryChunkRef] - Ref populated with retryChunk(index); the sender's
 *   onmessage handler calls it when the receiver NACKs a corrupted chunk
 * 
 * @returns {Object} - Contains the uploadFile function
 * @returns {Function} return.uploadFile - Async function to initiate file upload
 */
function useFileTransfer(config) {
  const {
    dataChannel,
    setTransferCompletion,
    setSpeed,
    byteSentRef,
    lastSenderChunkTimeRef,
    lastSenderBytesSentRef,
    lastUpdateTimeRef,
    lastUpdateTransferRef,
    canSendData,
    fileSizeRef,
    logConnectionType,
    retryChunkRef,
  } = config;

  // File currently being uploaded — kept so corrupted chunks can be re-sent on NACK.
  const currentFileRef = useRef(null);

  /**
   * Re-sends a single chunk (sender side of the NACK/retry protocol).
   * Called when the receiver reports a corrupted chunk via { nack: index }.
   * The chunk is re-read from the File at offset index * CHUNK_SIZE.
   *
   * @param {number} index - zero-based chunk index to retransmit
   */
  const retryChunk = useCallback(async (index) => {
    const file = currentFileRef.current;
    const channel = dataChannel.current;
    if (!file || !channel || channel.readyState !== "open") return;

    const start = index * CHUNK_SIZE;
    if (start >= file.size) return; // stale or unknown chunk index

    const payload = await file
      .slice(start, Math.min(start + CHUNK_SIZE, file.size))
      .arrayBuffer();
    if (channel.readyState !== "open") return; // may have closed during the read

    channel.send(encodeChunk(index, payload));
  }, [dataChannel]);

  // Keep the ref current so the sender's onmessage handler always reaches retryChunk.
  if (retryChunkRef) {
    retryChunkRef.current = retryChunk;
  }

  /**
   * Uploads a file over the data channel with chunking and progress tracking.
   * 
   * @param {File} file - The File object to upload (from <input type="file"> or drag-drop)
   * @returns {Promise<void>} Resolves when file transfer is complete (EOF sent)
   */
  const uploadFile = useCallback(
    async (file) => {
      // Validate data channel is open before proceeding
      if (!dataChannel.current || dataChannel.current.readyState !== "open") {
        console.error("Data Channel has not been initialised!!");
        return;
      }

      // ─── Configuration Constants ──────────────────────────────────────
      const MAX_BUFFERED_AMOUNT = 15 * 1024 * 1024; // 15 MB - throttle when buffer exceeds this
      const THROTTLE_DELAY = 5;                      // 5ms - delay between buffer checks

      currentFileRef.current = file;

      // ─── Reset Progress Tracking State ────────────────────────────────
      setTransferCompletion(0);
      setSpeed(0);
      byteSentRef.current = 0;
      lastSenderChunkTimeRef.current = Date.now();
      lastSenderBytesSentRef.current = 0;
      lastUpdateTimeRef.current = 0;
      lastUpdateTransferRef.current = 0;

      // ─── Send File Metadata ──────────────────────────────────────────
      const metadata = JSON.stringify({
        fileName: file.name,
        fileType: file.type,
        fileSize: file.size,
      });
      fileSizeRef.current = file.size;
      dataChannel.current.send(metadata);

      // Log connection type at transfer start (optional)
      logConnectionType?.();

      // ─── Wait for Data Channel to Be Ready ───────────────────────────
      await new Promise((resolve, reject) => {
        const check = () => {
          if (canSendData.current) {
            resolve();
          } else if (dataChannel.current.readyState === "open") {
            setTimeout(check, 100);
          } else {
            reject(new Error("Data closed while waiting"));
          }
        };
        check();
      });

      // ─── Stream File in Chunks ──────────────────────────────────────
      const stream = file.stream();
      const reader = stream.getReader();
      let chunkIndex = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();

          if (done) {
            // Transfer complete - send EOF marker and update progress to 100%
            setTransferCompletion(100);
            dataChannel.current.send("__EOF__");
            break;
          }

          // Split each read chunk into smaller pieces for controlled sending
          for (let i = 0; i < value.length; i += CHUNK_SIZE) {
            const chunk = value.slice(i, i + CHUNK_SIZE);

            // ─── Buffer Throttling ──────────────────────────────────────
            // Wait if the data channel's send buffer is too full
            while (
              dataChannel.current.readyState === "open" &&
              dataChannel.current.bufferedAmount > MAX_BUFFERED_AMOUNT
            ) {
              await new Promise((res) => setTimeout(res, THROTTLE_DELAY));
            }

            // Check if channel closed during throttle wait
            if (dataChannel.current.readyState !== "open") {
              throw new Error("Data channel closed during transfer");
            }

            try {
              // Frame the chunk with its index + CRC-32 so the receiver can
              // verify it and NACK it for retransmission when corrupted.
              dataChannel.current.send(encodeChunk(chunkIndex, chunk));
              chunkIndex += 1;

              // ─── Speed Calculation ──────────────────────────────────
              const now = Date.now();
              const bytesSent = byteSentRef.current + chunk.byteLength;
              const timeDelta = (now - (lastSenderChunkTimeRef.current || now)) / 1000;
              const bytesDelta = bytesSent - (lastSenderBytesSentRef.current || 0);

              // Only update speed if enough time has passed and throttle allows
              if (timeDelta > 0) {
                const instSpeed = parseFloat(
                  ((bytesDelta * 8) / (timeDelta * 1024 * 1024)).toFixed(2)
                );
                if (now - lastUpdateTimeRef.current >= PROGRESS_POLL_INTERVAL) {
                  setSpeed(instSpeed);
                  lastUpdateTimeRef.current = now;
                }
              }

              // ─── Update Tracking Refs ───────────────────────────────
              lastSenderChunkTimeRef.current = now;
              lastSenderBytesSentRef.current = bytesSent;
              byteSentRef.current += chunk.byteLength;

              // ─── Progress Update (throttled to configurable interval) ──
              if (now - lastUpdateTransferRef.current >= PROGRESS_POLL_INTERVAL) {
                setTransferCompletion(
                  parseFloat((byteSentRef.current / fileSizeRef.current) * 100)
                );
                lastUpdateTransferRef.current = now;
              }
            } catch (e) {
              console.error("Error sending chunk:", e);
            }
          }
        }
      } finally {
        // Always release the reader lock, even if an error occurs
        reader.releaseLock();
      }
    },
    [
      dataChannel,
      setTransferCompletion,
      setSpeed,
      byteSentRef,
      lastSenderChunkTimeRef,
      lastSenderBytesSentRef,
      lastUpdateTimeRef,
      lastUpdateTransferRef,
      canSendData,
      fileSizeRef,
      logConnectionType,
    ]
  );

  return { uploadFile };
}

export default useFileTransfer;