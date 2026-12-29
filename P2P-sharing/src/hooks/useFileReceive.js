import { useCallback, useRef } from "react";
import { PROGRESS_POLL_INTERVAL } from "../context/P2PContext";
import { CHUNK_SIZE, decodeChunk } from "../utils/transfer";

// ─── Chunk reliability policy ─────────────────────────────────────────────
const MAX_CHUNK_RETRIES = 3;    // NACKs per chunk before aborting the transfer
const MAX_PENDING_CHUNKS = 128; // ~32 MB cap on the out-of-order buffer
// shortcut: fixed cap because the Blob fallback buffers the whole file in RAM;
// could be made adaptive via navigator.storage.estimate(), or lifted entirely
// by streaming to OPFS + a Service Worker download (Firefox 111+/Safari 15.2+).
const MAX_FALLBACK_FILE_SIZE = 1024 * 1024 * 1024; // 1 GB

/**
 * useFileReceive - Encapsulates WebRTC file receive logic with chunked writing, progress tracking, and save dialog.
 *
 * This hook extracts the entire file receiving logic from App.jsx's `dataChannel.onmessage` handler, including:
 * - Metadata parsing (JSON) for fileName, fileType, fileSize
 * - Per-chunk CRC-32 verification: corrupted chunks are NACKed and the sender
 *   retransmits them (see utils/transfer.js)
 * - Reordering buffer so retransmitted chunks are written in the right order
 * - File data chunk writing via File System Access API, or — on browsers
 *   without it (Firefox, Safari) — buffered in memory and downloaded as a Blob
 * - Progress percentage calculation (throttled to configurable interval)
 * - Speed calculation in Mbps (throttled to PROGRESS_POLL_INTERVAL)
 * - EOF handling and ACK signaling
 * - Save file picker dialog integration
 *
 * @param {Object} config - All dependencies from App.jsx that this hook needs
 * @param {React.RefObject} config.dataChannel - Ref to the RTCDataChannel instance (receiver side)
 * @param {React.RefObject} config.writableStream - Ref to the WritableStream for file writing
 * @param {React.RefObject} config.fileNameRef - Ref storing received file name
 * @param {React.RefObject} config.fileTypeRef - Ref storing received file type
 * @param {React.RefObject} config.fileSizeRef - Ref storing total file size
 * @param {React.RefObject} config.metadataRef - Ref storing parsed metadata object
 * @param {React.RefObject} config.isMetaDataReceivedRef - Ref tracking if metadata has been processed
 * @param {Function} config.setTransferCompletion - State setter for download progress (0-100)
 * @param {Function} config.setReceiverSpeed - State setter for current receive speed (MB/s)
 * @param {Function} config.setAverageSpeed - State setter for average transfer speed after completion
 * @param {Function} config.setShowApprove - State setter to show approval dialog
 * @param {Function} config.setIsReadyToDownload - State setter to trigger save file picker
 * @param {React.RefObject} config.byteSentRef - Ref tracking total bytes received (used for progress calc)
 * @param {React.RefObject} config.lastChunkTimeRef - Ref for last chunk timestamp
 * @param {React.RefObject} config.lastBytesReceivedRef - Ref for last byte count snapshot
 * @param {React.RefObject} config.lastUpdateTimeRef - Ref for speed update throttle
 * @param {React.RefObject} config.lastUpdateTransferRef - Ref for progress update throttle
 *
 * @returns {Object} - Contains file receive functions and state management
 * @returns {Function} return.handleMessage - Function to handle incoming data channel messages
 * @returns {Function} return.askForLocation - Async function to trigger save file picker dialog
 */
function useFileReceive(config) {
  const {
    dataChannel,
    writableStream,
    fileNameRef,
    fileTypeRef,
    fileSizeRef,
    metadataRef,
    isMetaDataReceivedRef,
    setTransferCompletion,
    setReceiverSpeed,
    setAverageSpeed,
    setShowApprove,
    setIsReadyToDownload,
    byteSentRef,
    lastChunkTimeRef,
    lastBytesReceivedRef,
    lastUpdateTimeRef,
    lastUpdateTransferRef,
  } = config;

  // ─── Separate ref for tracking when transfer started (for average speed calc) ──
  const transferStartTimeRef = useRef(Date.now());

  // ─── Chunk reliability state ────────────────────────────────────────────
  const expectedIndexRef = useRef(0);         // index of the next chunk to write
  const pendingChunksRef = useRef(new Map()); // out-of-order chunks awaiting their gap
  const nackCountRef = useRef(new Map());     // NACKs sent per chunk index
  const eofPendingRef = useRef(false);        // EOF seen but chunks still missing

  // ─── Blob fallback state (Firefox/Safari: no File System Access API) ────
  const blobFallbackRef = useRef(false);
  const blobChunksRef = useRef([]);

  /**
   * Asks the sender to retransmit a corrupted chunk.
   * After MAX_CHUNK_RETRIES failed attempts the transfer is aborted by closing
   * the data channel (the sender's upload loop detects the close and stops).
   *
   * @param {number} index - corrupted chunk index to NACK
   */
  const sendNack = useCallback((index) => {
    const channel = dataChannel.current;
    if (!channel || channel.readyState !== "open") return;

    const attempts = (nackCountRef.current.get(index) || 0) + 1;
    nackCountRef.current.set(index, attempts);

    if (attempts > MAX_CHUNK_RETRIES) {
      console.error(
        `Chunk ${index} still corrupt after ${MAX_CHUNK_RETRIES} retries — aborting transfer`
      );
      channel.close();
      return;
    }

    channel.send(JSON.stringify({ nack: index }));
  }, [dataChannel]);

  /**
   * Writes one verified chunk payload — to the filesystem stream, or (in
   * fallback mode) to an in-memory buffer for the final Blob download.
   */
  const writePayload = useCallback(async (payload) => {
    if (blobFallbackRef.current) {
      blobChunksRef.current.push(payload);
    } else if (writableStream.current) {
      await writableStream.current.write(payload);
    }
  }, [writableStream, blobFallbackRef, blobChunksRef]);

  /**
   * Throttled speed + progress update after a chunk has been written.
   * @param {number} chunkBytes - payload size of the written chunk
   */
  const updateProgress = useCallback((chunkBytes) => {
    const now = Date.now();
    byteSentRef.current += chunkBytes;

    // ─── Speed Calculation (throttled to configurable interval) ─
    const timeDelta = (now - (lastChunkTimeRef.current || now)) / 1000;
    if (timeDelta > 0) {
      let instSpeed = (chunkBytes * 8) / (timeDelta * 1024 * 1024);
      instSpeed = parseFloat(instSpeed).toFixed(2);

      // Only update speed display at configured interval to avoid excessive re-renders
      if (now - lastUpdateTimeRef.current >= PROGRESS_POLL_INTERVAL) {
        setReceiverSpeed(parseFloat(instSpeed));
        lastUpdateTimeRef.current = now;
      }
    }

    // Update last chunk time for instantaneous speed calculation only
    lastChunkTimeRef.current = now;

    // ─── Progress Update (throttled to configurable interval) ─────
    if (now - lastUpdateTransferRef.current >= PROGRESS_POLL_INTERVAL) {
      const progress = (byteSentRef.current / fileSizeRef.current) * 100;
      setTransferCompletion(parseFloat(progress));
      lastUpdateTransferRef.current = now;
    }
  }, [
    byteSentRef, lastChunkTimeRef, lastUpdateTimeRef, lastUpdateTransferRef,
    fileSizeRef, setReceiverSpeed, setTransferCompletion,
  ]);

  /**
   * Finalizes a complete transfer: persists the file, computes average speed,
   * ACKs the sender and resets all state.
   */
  const finalizeTransfer = useCallback(async () => {
    if (blobFallbackRef.current) {
      // shortcut: buffers the whole file in RAM — unavoidable for Blob
      // downloads; very large files may hit memory limits on Firefox/Safari.
      const blob = new Blob(blobChunksRef.current, {
        type: fileTypeRef.current || "application/octet-stream",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = fileNameRef.current;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Delay revoking so the browser has picked up the blob reference.
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      blobChunksRef.current = [];
      blobFallbackRef.current = false;
    } else if (writableStream.current) {
      await writableStream.current.close();
    }

    setTransferCompletion(100);

    // Calculate average transfer speed
    const totalBytes = byteSentRef.current;
    const startTime = transferStartTimeRef.current; // When metadata received (transfer start)
    const endTime = Date.now();
    const elapsedSeconds = (endTime - startTime) / 1000;

    if (elapsedSeconds > 0 && totalBytes > 0) {
      // Average speed in Mbps: (bytes * 8 bits) / (seconds * 1024 * 1024)
      const avgSpeedMbps = parseFloat(((totalBytes * 8) / (elapsedSeconds * 1024 * 1024)).toFixed(2));
      setAverageSpeed(avgSpeedMbps);
    }

    // Send ACK back to sender
    dataChannel.current.send("__EOF_ACK__");

    // Reset state after file transfer completes
    isMetaDataReceivedRef.current = false;
    byteSentRef.current = 0;
    lastChunkTimeRef.current = null;
    lastBytesReceivedRef.current = 0;
    lastUpdateTimeRef.current = 0;
    lastUpdateTransferRef.current = 0;
    expectedIndexRef.current = 0;
    pendingChunksRef.current.clear();
    nackCountRef.current.clear();
    eofPendingRef.current = false;
    writableStream.current = null;
    setIsReadyToDownload(false);
    setShowApprove(false);

    // Notify sender to stop sending (cleanup)
    const reportMessage = { status: false };
    dataChannel.current.send(JSON.stringify(reportMessage));
  }, [
    fileTypeRef, fileNameRef, setTransferCompletion, setAverageSpeed, dataChannel,
    isMetaDataReceivedRef, byteSentRef, lastChunkTimeRef, lastBytesReceivedRef,
    lastUpdateTimeRef, lastUpdateTransferRef, transferStartTimeRef, writableStream,
    setIsReadyToDownload, setShowApprove, blobFallbackRef, blobChunksRef,
  ]);

  /**
   * Handles incoming data channel messages for file receiving.
   *
   * Processes four types of messages:
   * 1. Metadata (JSON string) - Sets up file info and shows approval dialog
   * 2. EOF marker ("__EOF__") - Finalizes the transfer once all chunks are verified
   * 3. File chunks (framed binary) - Verifies CRC-32, NACKs corruption, reorders
   *    retransmits, writes in order with progress tracking
   * 4. Anything else - warns
   *
   * @param {Event} event - The data channel message event containing the received data
   */
  const handleMessage = useCallback(
    async (event) => {
      // ─── Case 1: Receive Metadata ──────────────────────────────────────
      if (!isMetaDataReceivedRef.current) {
        if (typeof event.data === "string") {
          try {
            metadataRef.current = JSON.parse(event.data);
            fileNameRef.current =
              metadataRef.current.fileName || "received_file";
            fileTypeRef.current =
              metadataRef.current.fileType || "text/plain";
            fileSizeRef.current = metadataRef.current.fileSize;
            isMetaDataReceivedRef.current = true;

            // Reset progress tracking for new file
            setTransferCompletion(0);
            setReceiverSpeed(0);
            byteSentRef.current = 0;
            // Set transfer start time for average speed calculation
            transferStartTimeRef.current = Date.now();
            lastChunkTimeRef.current = Date.now();
            lastBytesReceivedRef.current = 0;
            lastUpdateTimeRef.current = 0;
            lastUpdateTransferRef.current = 0;

            // Reset chunk-reliability state for the new file
            expectedIndexRef.current = 0;
            pendingChunksRef.current.clear();
            nackCountRef.current.clear();
            eofPendingRef.current = false;

            // Reset Blob-fallback state too — an abandoned fallback transfer
            // must not leak its buffered chunks into the next download.
            blobFallbackRef.current = false;
            blobChunksRef.current = [];

            // Show approval dialog to user
            setShowApprove(true);
          } catch (e) {
            console.warn("Error parsing metadata:", e);
          }
        }
      }
      // ─── Case 2: Receive EOF Marker ────────────────────────────────────
      else if (typeof event.data === "string" && event.data === "__EOF__") {
        const totalChunks = Math.ceil((fileSizeRef.current || 0) / CHUNK_SIZE);

        if (
          pendingChunksRef.current.size > 0 ||
          expectedIndexRef.current < totalChunks
        ) {
          // Chunks are missing (dropped or retransmit still pending) — NACK
          // the gaps and wait for the retransmits before finalizing.
          eofPendingRef.current = true;
          for (let i = expectedIndexRef.current; i < totalChunks; i++) {
            if (!pendingChunksRef.current.has(i)) {
              sendNack(i);
            }
          }
          return;
        }

        await finalizeTransfer();
      }
      // ─── Case 3: Receive File Data Chunks ──────────────────────────────
      else if (event.data && (writableStream.current || blobFallbackRef.current)) {
        const buffer =
          event.data instanceof Blob
            ? await event.data.arrayBuffer()
            : event.data;
        const decoded = decodeChunk(buffer);

        if (!decoded) {
          console.error("Malformed chunk frame received");
          return;
        }

        if (!decoded.ok) {
          // Corrupted chunk → ask the sender to retransmit it
          sendNack(decoded.index);
          return;
        }

        const { index, payload } = decoded;

        if (index < expectedIndexRef.current) {
          return; // duplicate retransmit — already written
        }

        if (index > expectedIndexRef.current) {
          // Out of order (a retransmit is on its way for an earlier chunk) —
          // hold it until the gap is filled so writes stay in order.
          if (pendingChunksRef.current.size >= MAX_PENDING_CHUNKS) {
            console.error("Too many out-of-order chunks — aborting transfer");
            dataChannel.current?.close();
            return;
          }
          pendingChunksRef.current.set(index, payload);
          return;
        }

        // index === expectedIndex → write it, then flush any consecutive
        // chunks buffered while we waited for this one.
        try {
          await writePayload(payload);
          expectedIndexRef.current += 1;
          updateProgress(payload.byteLength);

          while (pendingChunksRef.current.has(expectedIndexRef.current)) {
            const buffered = pendingChunksRef.current.get(expectedIndexRef.current);
            pendingChunksRef.current.delete(expectedIndexRef.current);
            await writePayload(buffered);
            expectedIndexRef.current += 1;
            updateProgress(buffered.byteLength);
          }
        } catch (e) {
          console.error("Error writing chunk to stream:", e);
        }

        // If EOF arrived while waiting for retransmits, finish now.
        if (
          eofPendingRef.current &&
          pendingChunksRef.current.size === 0 &&
          expectedIndexRef.current >= Math.ceil((fileSizeRef.current || 0) / CHUNK_SIZE)
        ) {
          await finalizeTransfer();
        }
      }
      // ─── Case 4: Unknown data ──────────────────────────────────────────
      else {
        console.warn("Unknown data received or no writable stream available");
      }
    },
    [
      isMetaDataReceivedRef,
      metadataRef,
      fileNameRef,
      fileTypeRef,
      fileSizeRef,
      setTransferCompletion,
      setReceiverSpeed,
      setShowApprove,
      byteSentRef,
      lastChunkTimeRef,
      lastBytesReceivedRef,
      lastUpdateTimeRef,
      lastUpdateTransferRef,
      transferStartTimeRef,
      writableStream,
      blobFallbackRef,
      dataChannel,
      sendNack,
      writePayload,
      updateProgress,
      finalizeTransfer,
    ]
  );

  /**
   * Starts the download: opens the browser's save file picker (File System
   * Access API) and creates a WritableStream for incoming chunks.
   *
   * Browsers without the File System Access API (Firefox, Safari) fall back to
   * buffering chunks in memory; the file is downloaded as a Blob when the
   * transfer completes (see finalizeTransfer).
   *
   * If the user cancels or an error occurs, it sends a rejection message to the sender.
   */
  const askForLocation = useCallback(async () => {
    // ─── Blob fallback (Firefox / Safari) ─────────────────────────────────
    if (typeof window.showSaveFilePicker !== "function") {
      // The fallback buffers the entire file in RAM — refuse files too large
      // to hold safely instead of crashing the tab. Closing the channel makes
      // the sender's upload loop fail with its existing "Transfer failed" path.
      if (fileSizeRef.current > MAX_FALLBACK_FILE_SIZE) {
        console.warn(
          `File is too large (${fileSizeRef.current} bytes) for the ` +
            `in-memory fallback on this browser — rejecting transfer`
        );
        setIsReadyToDownload(false);
        dataChannel.current?.close();
        return;
      }

      blobFallbackRef.current = true;
      blobChunksRef.current = [];

      // Notify sender that receiver is ready to receive data
      const reportMessage = { status: true };
      dataChannel.current.send(JSON.stringify(reportMessage));
      return;
    }

    try {
      // Extract file extension from filename
      const ext = fileNameRef.current.split(".").pop();

      // Trigger browser save dialog with suggested name and type filter
      const fileHandle = await window.showSaveFilePicker({
        suggestedName: fileNameRef.current,
        types: [
          {
            description: "Received File",
            accept: { [fileTypeRef.current]: ["." + ext] },
          },
        ],
      });

      // Create writable stream for file chunks
      writableStream.current = await fileHandle.createWritable();

      // Notify sender that receiver is ready to receive data
      const reportMessage = { status: true };
      dataChannel.current.send(JSON.stringify(reportMessage));
    } catch (err) {
      // User cancelled the dialog or an error occurred
      setIsReadyToDownload(false);

      // If data channel is still open, send rejection message to sender
      if (dataChannel.current && dataChannel.current.readyState === "open") {
        const reportMessage = { status: false };
        dataChannel.current.send(JSON.stringify(reportMessage));
      }
    }
  }, [
    fileNameRef, fileTypeRef, fileSizeRef, writableStream, setIsReadyToDownload,
    dataChannel, blobFallbackRef, blobChunksRef,
  ]);

  return { handleMessage, askForLocation };
}

export default useFileReceive;