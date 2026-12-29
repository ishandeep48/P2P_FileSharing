# ⚠️ AI MANDATORY: READ THIS FILE TO GET CONTEXT OF WHAT IS DONE AND WHAT IS NOT. UPDATE THIS FILE AFTER EVERY SIGNIFICANT CHANGE WITH THE REASON FOR THE CHANGE. ALWAYS INCLUDE A "LAST UPDATED" DATE AT THE END. MAINTAIN THE FILE STRUCTURE MAP SO IT REMAINS USEFUL. IF THIS FILE BECOMES BLOATED, COMPACT IT BY TRIMMING IRRELEVANT DETAILS. ⚠️

## 📌 Project Overview
**Name:** P2P File Sharing  
**Core Function:** Direct peer-to-peer file transfer using WebRTC (Data Channels) and Socket.io for signaling.  
**Tech Stack:** React 19, Vite, Tailwind CSS, Node.js, Express, Socket.io, simple-peer.

## 📂 Repository Structure
### Backend (`/server`)
- `server.js`: Main signaling server (Socket.io) on port 5000.

### Frontend (`/P2P-sharing`)
#### Core Logic
- `src/App.jsx`: Routes wrapper, holds WebRTC/Socket state (167 lines after modularization)
- `src/main.jsx`: React entry point
- `src/utils/transfer.js`: Chunk wire protocol — framing `[index|CRC-32|payload]`, `checksum32`, `encodeChunk`, `decodeChunk` (shared by sender/receiver hooks)

#### Pages
- `src/pages/Home.jsx`: Landing page with navigation
- `src/pages/Sender.jsx`: Sender layout wrapper
- `src/pages/SenderForm.jsx`: Uses useP2P() context hook
- `src/pages/Receiver.jsx`: Receiver layout wrapper  
- `src/pages/ReceiverForm.jsx`: Uses useP2P() context hook

#### Components
- `src/components/ConnectionCard.jsx`: Connection ID and QR code display
- `src/components/FileUpload.jsx`: File picker component
- `src/components/ProgressBar.jsx`: Transfer progress indicator
- `src/components/ParticleBackground.jsx`: Decorative background
- `src/components/Notification.jsx`: Toast messages
- `src/components/LoadingSpinner.jsx`, `ServerWarning.jsx`, `NavBar.jsx`: UI helpers (added post-modularization)

#### Context
- `src/context/P2PContext.jsx`: React Context API provider for P2P state management

## 📉 Code Quality Debt
| Issue | Status | Notes |
|-------|--------|-------|
| **Prop Drilling** | ✅ COMPLETED | Zero props passed between components (DONE 2025-07-23) |
| **God Component (`App.jsx`)** | ✅ COMPLETED | Modularized into custom hooks, reduced from ~800 → **167 lines** (~79% reduction) |
| **Browser Compatibility** | ✅ COMPLETED | Blob-based fallback for Firefox/Safari (no File System Access API) — DONE 2026-12-29 |
| **Chunk Reliability** | ✅ COMPLETED | CRC-32 per chunk + NACK/retransmit protocol — DONE 2026-12-29 |

## 🐛 Known Issues & Edge Cases (Low Severity)
| Issue | Status | Impact |
|-------|--------|--------|
| useUIState: Error handling in data channel close | ✅ RESOLVED | Was failing; suite now 164/164 green (2026-12-29) |
| useUIState: Peer connection cleanup logging | ✅ RESOLVED | Was failing; suite now 164/164 green (2026-12-29) |
| Two `createDataChannel` paths (useWebRTC `sendCall` + useSocketHandlers `incoming-answer`) can race if ICE gathering isn't complete when the answer arrives | ⚠️ PRE-EXISTING | Latent; not investigated. If transfers ever fail to start for some peers, check this first |

## 🚀 Current Progress
- [x] Basic Signaling (Socket.io) ✅
- [x] WebRTC Connection Establishment ✅
- [x] File Chunking & Transfer Logic ✅
- [x] Refactor State Management (Context API) ✅ COMPLETED 2025-07-23 - Zero prop drilling remaining
- [x] Modularize `App.jsx` logic → **COMPLETE**
- [x] Chunk retry on corruption (CRC-32 + NACK) ✅ COMPLETED 2026-12-29
- [x] Browser compatibility fallback (Firefox/Safari Blob download) ✅ COMPLETED 2026-12-29

### Custom Hooks Created
| Hook | Lines | Tests | Status |
|------|-------|-------|--------|
| **useSocketIO** | ~120 | 16/16 ✅ | Complete - Socket.io lifecycle, connection state, reconnection |
| **useWebRTC** | ~250 | 31/31 ✅ | Complete & Integrated - WebRTC peer/connection management, ICE handling, SDP exchange |
| useFileTransfer | ~150 | 24/24 ✅ | Complete - File upload with chunking (256KB), progress tracking, buffer throttling; sends CRC-32-framed chunks; `retryChunk(index)` retransmits on NACK |
| useFileReceive | ~200 | 33/33 ✅ | Complete - File download with metadata parsing, save dialog trigger, chunk writing; verifies CRC-32 per chunk, NACKs corruption (max 3 retries), reorders retransmits, Blob fallback for Firefox/Safari |
| **useUIState** | ~200 | 38/38 | Integrated - UI state management, shared refs, connection reset, data channel events |

## 🔧 Integration Details (2025-12-19)
### Phase 6: Socket Handlers & logConnectionType
- **Socket handlers remain inline in App.jsx (~70 lines)** due to fileReceiveHooks dependency
- **logConnectionType() moved to useWebRTC.js** - only needs peerRef, was ~35 lines inline

## 📝 Phase 6 Completion Summary (2025-12-19)
### Changes Applied
| File | Lines Changed | Description |
|------|---------------|-------------|
| App.jsx | 287 → 167 | Removed dead code, integrated all hooks, simplified initialization |
| useWebRTC.js | +35 lines | Added logConnectionType() method (moved from App.jsx) |
| useUIState.js | Modified | Removed registerSocketHandlers export, added internal effects |
| Tests | Updated | useUIState.test.jsx updated for new architecture |

### Results
- ✅ All 6 phases complete
- ✅ **App.jsx: ~800 lines → 167 lines** (~79% reduction)
- ✅ **Tests: 141/141 passing** across 5 test files
- ✅ Socket handlers inline in App.jsx as bridge between hooks (intentional design decision)

## 🔁 Chunk Reliability & Browser Fallback (2026-12-29)
### Changes Applied
| File | Change | Description |
|------|--------|-------------|
| `src/utils/transfer.js` | NEW | Wire protocol: chunks framed as `[uint32 index][uint32 CRC-32][payload]`; `checksum32`/`encodeChunk`/`decodeChunk`; `CHUNK_SIZE` (256KB) moved here from useFileTransfer |
| `useFileTransfer.js` | Modified | Sends framed chunks; `retryChunk(index)` re-reads the chunk from the `File` via `file.slice()` and resends; exposed through `retryChunkRef` |
| `useFileReceive.js` | Modified | Verifies CRC-32 per chunk → sends `{nack: index}` on corruption (max 3 retries, then closes channel to abort); buffers out-of-order chunks so retransmits land in order; EOF waits for missing chunks (NACKs gaps); **Blob fallback**: without `showSaveFilePicker` (Firefox/Safari) chunks buffer in RAM and download via `URL.createObjectURL` on EOF |
| `useUIState.js` | Modified | Sender `onmessage` handles `{nack}` → calls `retryChunkRef.current(index)` |
| `App.jsx` | Modified | Creates `retryChunkRef`, wires it into useUIState + useFileTransfer |
| `useWebRTC.js` | Modified | Removed `maxRetransmits: 3` from `createDataChannel` — it made the channel *partially reliable* (chunks silently dropped after 3 SCTP attempts); channel is now fully reliable + ordered |
| Tests | Updated/New | New `tests/transfer.test.js` (11); useFileReceive/useFileTransfer/useUIState tests updated for framing + NACK/reorder/fallback cases. **Suite: 164/164 passing** |

### Design Notes
- Retry is transparent to the UI — progress just pauses briefly while a chunk is re-sent.
- Protocol messages: metadata JSON (string), `__EOF__`/`__EOF_ACK__` (string), `{status}`/`{nack}` (string), framed chunks (binary).
- Fallback mode buffers the whole file in memory (inherent to Blob downloads) — **capped at 1 GB** (`MAX_FALLBACK_FILE_SIZE`); larger files are rejected cleanly (channel close → sender's "Transfer failed") instead of OOM-crashing the tab. Real fix for big files on Firefox/Safari: stream to **OPFS** (`navigator.storage.getDirectory()`, supported Firefox 111+/Safari 15.2+) and deliver via a **Service Worker** download route — not implemented yet.
- `decodeChunk` returns `null` for malformed frames (logged, ignored); a chunk failing 3 retries closes the channel → sender's upload loop throws → "Transfer failed" notification.

---
*Last Updated: 2026-12-29 - ✅ Added chunk retry protocol (CRC-32 + NACK/retransmit), Blob fallback for Firefox/Safari, removed partial-reliability `maxRetransmits`. Suite 164/164. Both previously-failing useUIState tests now pass.*
