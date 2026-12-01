import { derived, get, writable } from "svelte/store";
import {
  AvesClient,
  type AvesError,
  type AvesErrorCode,
  type AvesPeerStats,
  type AvesVideoConstraints,
  type CreateRoomOptions,
  type FileTransferInfo,
  type FileTransferProgress,
  type FileTransferResult,
  type LocalAudioState,
  type LocalVideoState,
  type Participant,
  type ScreenShareState,
} from "@yrzhao/aves-core";
import { formatFriendlyError } from "../utils";

const SIGNALING_SERVER_URL =
  import.meta.env.VITE_SIGNALING_URL || "ws://localhost:8080";

const FILE_CHUNK_SIZE = 32 * 1024;
const AUTO_ACCEPT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_RECEIVE_FILE_BYTES = 100 * 1024 * 1024; // 100 MiB
const DEFAULT_VIDEO_CONSTRAINTS: AvesVideoConstraints = {
  width: 1280,
  height: 720,
  frameRate: 30,
};

function resolveIceServers(): RTCIceServer[] {
  const raw = import.meta.env.VITE_ICE_SERVERS;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as RTCIceServer[];
      }
    } catch {
      const urls = raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (urls.length > 0) {
        return [{ urls }];
      }
    }
  }
  return [{ urls: "stun:stun.l.google.com:19302" }];
}

export const SDK_VERSIONS = {
  core: "1.2.0",
  node: "1.2.0",
} as const;

export const MAX_FILE_SIZE_BYTES = MAX_RECEIVE_FILE_BYTES;

const ErrorMessages = {
  CREATE_ROOM_FAILED: "创建房间失败",
  JOIN_ROOM_FAILED: "加入房间失败",
  ROOM_ID_MISSING: "房间 ID 不存在",
  CONNECTION_FAILED: "连接失败",
  RECONNECTING: "正在重新连接...",
} as const;

export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "failed";

export interface PeerConnectionState {
  peerId: string;
  peerName: string;
  connectionState: RTCPeerConnectionState;
  dataChannelState: RTCDataChannelState | "closed";
  fileChannelState: RTCDataChannelState | "closed";
}

export interface DemoFileTransfer extends FileTransferInfo {
  /** Composite key `${peerId}:${transferId}` to prevent cross-peer ID collisions. */
  key: string;
  peerName: string;
  bytesTransferred: number;
  progress: number;
  status: "in-progress" | "completed" | "cancelled" | "failed";
  startedAt: number;
  speedBps?: number;
  blob?: Blob;
  checksumVerified?: boolean;
  error?: string;
}

export interface PendingIncomingFileOffer {
  key: string;
  peerId: string;
  peerName: string;
  info: FileTransferInfo;
  accept: () => void;
  reject: () => void;
}

export interface RemoteMediaMuteState {
  audioMuted: boolean;
  videoMuted: boolean;
}

export interface DemoServerHealth {
  connections: number;
  rooms: number;
  storage: "memory" | "redis" | "mongodb";
  roomTimeout: number;
  uptime: number;
}

export interface DemoServerMetrics extends DemoServerHealth {
  participants: number;
  pendingDisconnects: number;
  rateLimitBuckets: number;
  reconnectGraceMs: number;
  maxMessageSize: number;
}

export interface DemoServerRoom {
  id: string;
  name?: string;
  maxCapacity?: number;
  hasPassword: boolean;
  participantCount: number;
  createdAt: number;
}

export interface DemoAvesError {
  name: string;
  message: string;
  code?: AvesErrorCode | string;
  stage?: string;
  retryable?: boolean;
  peerId?: string;
  roomId?: string;
  requestId?: string;
}

export type DiagnosticEventLevel = "info" | "warn" | "error";
export type DiagnosticEventSource =
  | "aves-core"
  | "aves-node"
  | "signaling"
  | "peer"
  | "media"
  | "file";

export interface DemoDiagnosticEvent {
  id: string;
  timestamp: number;
  level: DiagnosticEventLevel;
  source: DiagnosticEventSource;
  message: string;
  details?: Record<string, unknown>;
}

const DEFAULT_AUDIO_STATE: LocalAudioState = {
  active: false,
  muted: false,
};

const DEFAULT_VIDEO_STATE: LocalVideoState = {
  active: false,
  muted: false,
};

const DEFAULT_SCREEN_SHARE_STATE: ScreenShareState = {
  active: false,
  source: "camera",
};

const roomId = writable<string | null>(null);
const participants = writable<Participant[]>([]);
const currentUserId = writable<string>("");
const currentUserName = writable<string>("");
const isConnecting = writable<boolean>(false);
const error = writable<string | null>(null);
const connectionState = writable<ConnectionState>("disconnected");
const peerStates = writable<Map<string, PeerConnectionState>>(new Map());
const localAudioState = writable<LocalAudioState>(DEFAULT_AUDIO_STATE);
const localVideoState = writable<LocalVideoState>(DEFAULT_VIDEO_STATE);
const screenShareState = writable<ScreenShareState>(DEFAULT_SCREEN_SHARE_STATE);
const remoteAudioStreams = writable<Map<string, MediaStream>>(new Map());
const remoteVideoStreams = writable<Map<string, MediaStream>>(new Map());
const remoteMutedTracks = writable<Map<string, RemoteMediaMuteState>>(new Map());
const peerStatsMap = writable<Map<string, AvesPeerStats>>(new Map());
const fileTransfers = writable<DemoFileTransfer[]>([]);
const pendingIncomingFiles = writable<PendingIncomingFileOffer[]>([]);
const autoAcceptSmallFiles = writable<boolean>(true);
const localPreviewStream = writable<MediaStream | null>(null);
const serverHealth = writable<DemoServerHealth | null>(null);
const serverMetrics = writable<DemoServerMetrics | null>(null);
const serverRooms = writable<DemoServerRoom[]>([]);
const serverDiagnosticsError = writable<string | null>(null);
const lastAvesError = writable<DemoAvesError | null>(null);
const diagnosticEvents = writable<DemoDiagnosticEvent[]>([]);

let clientInstance: AvesClient | null = null;
let diagnosticsPollTimer: ReturnType<typeof setInterval> | null = null;
let statsPollTimer: ReturnType<typeof setInterval> | null = null;
let diagnosticEventSequence = 0;
let cameraPreviewStream: MediaStream | null = null;
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY = 3000;

function transferCompositeKey(peerId: string, transferId: string): string {
  return `${peerId}:${transferId}`;
}

const client = derived([roomId], (_, set) => {
  set(clientInstance);
});

function getDiagnosticsBaseUrl(signalingUrl = SIGNALING_SERVER_URL): string {
  const url = new URL(signalingUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

function appendDiagnosticEvent(
  level: DiagnosticEventLevel,
  source: DiagnosticEventSource,
  message: string,
  details?: Record<string, unknown>,
): void {
  const timestamp = Date.now();
  const event: DemoDiagnosticEvent = {
    id: `${timestamp}-${++diagnosticEventSequence}`,
    timestamp,
    level,
    source,
    message,
    details,
  };

  diagnosticEvents.update((items) => [event, ...items].slice(0, 50));
}

function normalizeAvesError(err: unknown): DemoAvesError {
  if (err instanceof Error) {
    const maybeAvesError = err as AvesError;
    return {
      name: maybeAvesError.name || "Error",
      message: maybeAvesError.message,
      code: maybeAvesError.code,
      stage: maybeAvesError.stage,
      retryable: maybeAvesError.retryable,
      peerId: maybeAvesError.peerId,
      roomId: maybeAvesError.roomId,
      requestId: maybeAvesError.requestId,
    };
  }

  const maybeError = err as Partial<DemoAvesError> | null;
  if (maybeError && typeof maybeError === "object") {
    return {
      name: typeof maybeError.name === "string" ? maybeError.name : "AvesError",
      message:
        typeof maybeError.message === "string"
          ? maybeError.message
          : "Unknown aves error",
      code: maybeError.code,
      stage: maybeError.stage,
      retryable: maybeError.retryable,
      peerId: maybeError.peerId,
      roomId: maybeError.roomId,
      requestId: maybeError.requestId,
    };
  }

  return {
    name: "Error",
    message: String(err),
  };
}

function recordAvesError(err: unknown): DemoAvesError {
  const avesError = normalizeAvesError(err);
  lastAvesError.set(avesError);
  appendDiagnosticEvent("error", "aves-core", avesError.message, {
    code: avesError.code,
    stage: avesError.stage,
    retryable: avesError.retryable,
    peerId: avesError.peerId,
    roomId: avesError.roomId,
    requestId: avesError.requestId,
  });
  return avesError;
}

function getClient(): AvesClient {
  if (!clientInstance) {
    clientInstance = new AvesClient({
      signalingUrl: SIGNALING_SERVER_URL,
      iceServers: resolveIceServers(),
      fileChunkSize: FILE_CHUNK_SIZE,
      heartbeatIntervalMs: 15_000,
      fileTransfer: {
        maxReceiveFileSize: MAX_RECEIVE_FILE_BYTES,
        onIncomingTransfer: (peerId, info) => {
          if (get(autoAcceptSmallFiles) && info.size <= AUTO_ACCEPT_MAX_BYTES) {
            return true;
          }
          const key = transferCompositeKey(peerId, info.transferId);
          return new Promise<boolean>((resolve) => {
            const settle = (accepted: boolean) => {
              pendingIncomingFiles.update((items) =>
                items.filter((item) => item.key !== key),
              );
              resolve(accepted);
            };
            pendingIncomingFiles.update((items) => [
              ...items.filter((item) => item.key !== key),
              {
                key,
                peerId,
                peerName: getPeerName(peerId),
                info,
                accept: () => settle(true),
                reject: () => settle(false),
              },
            ]);
          });
        },
      },
      video: DEFAULT_VIDEO_CONSTRAINTS,
      reconnect: {
        maxAttempts: MAX_RECONNECT_ATTEMPTS,
        delay: RECONNECT_DELAY,
        requestTimeoutMs: 30000,
      },
      debug: import.meta.env.DEV,
    });

    setupEventListeners(clientInstance);
    localAudioState.set(clientInstance.getLocalAudioState());
    localVideoState.set(clientInstance.getLocalVideoState());
    screenShareState.set(clientInstance.getScreenShareState());
    appendDiagnosticEvent("info", "aves-core", "AvesClient initialized", {
      signalingUrl: SIGNALING_SERVER_URL,
      coreVersion: SDK_VERSIONS.core,
    });
  }

  return clientInstance;
}

function setupEventListeners(client: AvesClient): void {
  client.on("userJoined", (user: Participant) => {
    participants.update((prev) => {
      if (prev.some((participant) => participant.id === user.id)) {
        return prev;
      }

      return [...prev, user];
    });
    appendDiagnosticEvent("info", "signaling", `${user.name} joined`, {
      peerId: user.id,
    });
  });

  client.on("sessionRestored", (restoredParticipants: Participant[]) => {
    participants.set(restoredParticipants);
    const activeIds = new Set(restoredParticipants.map((p) => p.id));
    peerStates.update((states) => {
      const next = new Map(states);
      for (const id of next.keys()) {
        if (!activeIds.has(id)) next.delete(id);
      }
      return next;
    });
    remoteAudioStreams.update((streams) => {
      const next = new Map(streams);
      for (const id of next.keys()) {
        if (!activeIds.has(id)) next.delete(id);
      }
      return next;
    });
    remoteVideoStreams.update((streams) => {
      const next = new Map(streams);
      for (const id of next.keys()) {
        if (!activeIds.has(id)) next.delete(id);
      }
      return next;
    });
    appendDiagnosticEvent("info", "signaling", "Session restored after reconnect", {
      participants: restoredParticipants.length,
    });
  });

  client.on("userLeft", (userId: string) => {
    participants.update((prev) =>
      prev.filter((participant) => participant.id !== userId),
    );
    peerStates.update((states) => {
      states.delete(userId);
      return new Map(states);
    });
    remoteAudioStreams.update((streams) => {
      streams.delete(userId);
      return new Map(streams);
    });
    remoteVideoStreams.update((streams) => {
      streams.delete(userId);
      return new Map(streams);
    });
    remoteMutedTracks.update((muted) => {
      muted.delete(userId);
      return new Map(muted);
    });
    peerStatsMap.update((stats) => {
      stats.delete(userId);
      return new Map(stats);
    });
    pendingIncomingFiles.update((items) =>
      items.filter((item) => item.peerId !== userId),
    );
    appendDiagnosticEvent("info", "signaling", "Peer left room", {
      peerId: userId,
    });
  });

  client.on("error", (err: Error) => {
    console.error("[AvesService] Error:", err);
    const avesError = recordAvesError(err);
    const isFatalSignalingError =
      !avesError.retryable &&
      (avesError.code === "SIGNALING_CONNECTION_FAILED" ||
        avesError.code === "UNAUTHORIZED" ||
        avesError.code === "ROOM_NOT_FOUND");
    if (isFatalSignalingError) {
      error.set(formatFriendlyError(avesError));
      connectionState.set("failed");
    }
  });

  client.on("signalingStateChange", (state: string) => {
    appendDiagnosticEvent("info", "signaling", `Signaling ${state}`);
    if (state === "connected") {
      connectionState.set("connected");
      error.set(null);
    } else if (state === "connecting") {
      connectionState.set(get(roomId) ? "reconnecting" : "connecting");
    } else if (state === "disconnected") {
      // Let AvesClient's built-in exponential backoff + restoreRoomSession handle reconnects
      // instead of racing a duplicate manual joinRoom loop.
      connectionState.set(get(roomId) ? "reconnecting" : "disconnected");
    }
  });

  client.on(
    "connectionStateChange",
    (peerId: string, state: RTCPeerConnectionState) => {
      updatePeerState(peerId, { connectionState: state });
      appendDiagnosticEvent("info", "peer", `Peer connection ${state}`, {
        peerId,
      });
    },
  );

  client.on(
    "dataChannelStateChange",
    (peerId: string, state: RTCDataChannelState) => {
      updatePeerState(peerId, { dataChannelState: state });
      appendDiagnosticEvent("info", "peer", `DataChannel ${state}`, {
        peerId,
      });
    },
  );

  client.on(
    "fileChannelStateChange",
    (peerId: string, state: RTCDataChannelState) => {
      updatePeerState(peerId, { fileChannelState: state });
      appendDiagnosticEvent("info", "peer", `FileChannel ${state}`, {
        peerId,
      });
    },
  );

  client.on("localAudioStateChange", (state: LocalAudioState) => {
    localAudioState.set(state);
    appendDiagnosticEvent("info", "media", "Local audio state changed", {
      ...state,
    });
  });

  client.on(
    "remoteAudioTrack",
    (peerId: string, stream: MediaStream, track: MediaStreamTrack) => {
      remoteAudioStreams.update((streams) => {
        streams.set(peerId, stream);
        return new Map(streams);
      });
      remoteMutedTracks.update((map) => {
        const prev = map.get(peerId) ?? { audioMuted: false, videoMuted: false };
        map.set(peerId, { ...prev, audioMuted: Boolean(track?.muted) });
        return new Map(map);
      });
      appendDiagnosticEvent("info", "media", "Remote audio track received", {
        peerId,
      });
    },
  );

  client.on("localVideoStateChange", (state: LocalVideoState) => {
    localVideoState.set(state);
    if (!state.active && !get(screenShareState).active) {
      localPreviewStream.set(null);
    }
    appendDiagnosticEvent("info", "media", "Local video state changed", {
      ...state,
    });
  });

  client.on(
    "remoteVideoTrack",
    (peerId: string, stream: MediaStream, track: MediaStreamTrack) => {
      remoteVideoStreams.update((streams) => {
        streams.set(peerId, stream);
        return new Map(streams);
      });
      remoteMutedTracks.update((map) => {
        const prev = map.get(peerId) ?? { audioMuted: false, videoMuted: false };
        map.set(peerId, { ...prev, videoMuted: Boolean(track?.muted) });
        return new Map(map);
      });
      appendDiagnosticEvent("info", "media", "Remote video track received", {
        peerId,
      });
    },
  );

  client.on("screenShareStateChange", (state: ScreenShareState) => {
    screenShareState.set(state);
    // Sync preview stream when browser native "Stop sharing" button ends capture.
    if (!state.active) {
      localPreviewStream.set(
        get(localVideoState).active ? cameraPreviewStream : null,
      );
    }
    appendDiagnosticEvent("info", "media", "Screen share state changed", {
      ...state,
    });
  });

  client.on(
    "remoteTrackEnded",
    (peerId: string, kind: "audio" | "video") => {
      if (kind === "video") {
        remoteVideoStreams.update((streams) => {
          streams.delete(peerId);
          return new Map(streams);
        });
      } else {
        remoteAudioStreams.update((streams) => {
          streams.delete(peerId);
          return new Map(streams);
        });
      }
      appendDiagnosticEvent("info", "media", `Remote ${kind} track ended`, {
        peerId,
      });
    },
  );

  client.on(
    "remoteTrackMuted",
    (peerId: string, kind: "audio" | "video", muted: boolean) => {
      remoteMutedTracks.update((map) => {
        const prev = map.get(peerId) ?? { audioMuted: false, videoMuted: false };
        map.set(
          peerId,
          kind === "video"
            ? { ...prev, videoMuted: muted }
            : { ...prev, audioMuted: muted },
        );
        return new Map(map);
      });
    },
  );

  client.on("fileTransferStarted", (peerId: string, info: FileTransferInfo) => {
    upsertFileTransfer({
      ...info,
      key: transferCompositeKey(peerId, info.transferId),
      peerName: getPeerName(peerId),
      bytesTransferred: 0,
      progress: 0,
      status: "in-progress",
      startedAt: Date.now(),
    });
    appendDiagnosticEvent("info", "file", `File transfer started: ${info.name}`, {
      peerId,
      transferId: info.transferId,
      size: info.size,
    });
  });

  client.on(
    "fileTransferProgress",
    (peerId: string, progress: FileTransferProgress) => {
      const key = transferCompositeKey(peerId, progress.transferId);
      const existing = get(fileTransfers).find((item) => item.key === key);
      const startedAt = existing?.startedAt ?? Date.now();
      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
      upsertFileTransfer({
        ...progress,
        key,
        peerName: getPeerName(peerId),
        status: "in-progress",
        startedAt,
        speedBps: progress.bytesTransferred / elapsedSec,
      });
      if (progress.progress === 100) {
        appendDiagnosticEvent("info", "file", `File transfer reached 100%: ${progress.name}`, {
          peerId,
          transferId: progress.transferId,
        });
      }
    },
  );

  client.on(
    "fileTransferCompleted",
    (peerId: string, result: FileTransferResult) => {
      const key = transferCompositeKey(peerId, result.transferId);
      const existing = get(fileTransfers).find((item) => item.key === key);
      upsertFileTransfer({
        ...result,
        key,
        peerName: getPeerName(peerId),
        bytesTransferred: result.size,
        progress: 100,
        status: "completed",
        startedAt: existing?.startedAt ?? Date.now(),
        blob: result.blob,
        checksumVerified: result.checksumVerified,
      });
      appendDiagnosticEvent("info", "file", `File transfer completed: ${result.name}`, {
        peerId,
        transferId: result.transferId,
        size: result.size,
      });
    },
  );

  client.on(
    "fileTransferFailed",
    (peerId: string, info: FileTransferInfo | null, transferError: Error) => {
      if (!info) {
        return;
      }
      const key = transferCompositeKey(peerId, info.transferId);
      const existing = get(fileTransfers).find((item) => item.key === key);
      const code = (transferError as Partial<AvesError>).code;
      const isCancelled = code === "FILE_TRANSFER_CANCELLED";

      upsertFileTransfer({
        ...info,
        key,
        peerName: getPeerName(peerId),
        // Preserve partial progress instead of wiping to 0 on failure/cancel.
        bytesTransferred: existing?.bytesTransferred ?? 0,
        progress: existing?.progress ?? 0,
        status: isCancelled ? "cancelled" : "failed",
        startedAt: existing?.startedAt ?? Date.now(),
        error: formatFriendlyError(transferError, transferError.message),
      });
      appendDiagnosticEvent("error", "file", `File transfer failed: ${info.name}`, {
        peerId,
        transferId: info.transferId,
        error: transferError.message,
      });
    },
  );
}

function updatePeerState(
  peerId: string,
  updates: Partial<Omit<PeerConnectionState, "peerId" | "peerName">>,
): void {
  peerStates.update((states) => {
    const existing = states.get(peerId);

    const newState: PeerConnectionState = {
      peerId,
      peerName: getPeerName(peerId),
      connectionState:
        updates.connectionState ?? existing?.connectionState ?? "new",
      dataChannelState:
        updates.dataChannelState ?? existing?.dataChannelState ?? "closed",
      fileChannelState:
        updates.fileChannelState ?? existing?.fileChannelState ?? "closed",
    };

    states.set(peerId, newState);
    return new Map(states);
  });
}

function upsertFileTransfer(transfer: DemoFileTransfer): void {
  fileTransfers.update((items) => {
    const next = [...items];
    const index = next.findIndex((item) => item.key === transfer.key);

    if (index === -1) {
      next.unshift(transfer);
      return next;
    }

    next[index] = {
      ...next[index],
      ...transfer,
    };
    return next;
  });
}

function getPeerName(peerId: string): string {
  const participant = get(participants).find((item) => item.id === peerId);
  return participant?.name || peerId;
}

function isClientInitialized(): boolean {
  return clientInstance !== null;
}

async function fetchServerDiagnostics(): Promise<{
  health: DemoServerHealth;
  metrics: DemoServerMetrics;
  rooms: DemoServerRoom[];
} | null> {
  try {
    const baseUrl = getDiagnosticsBaseUrl();
    const [healthResponse, metricsResponse, roomsResponse] = await Promise.all([
      fetch(`${baseUrl}/health`),
      fetch(`${baseUrl}/metrics`),
      fetch(`${baseUrl}/rooms`),
    ]);

    if (!healthResponse.ok) {
      throw new Error(`Health request failed with ${healthResponse.status}`);
    }

    if (!roomsResponse.ok) {
      throw new Error(`Rooms request failed with ${roomsResponse.status}`);
    }

    if (!metricsResponse.ok) {
      throw new Error(`Metrics request failed with ${metricsResponse.status}`);
    }

    const health = (await healthResponse.json()) as DemoServerHealth;
    const metrics = (await metricsResponse.json()) as DemoServerMetrics;
    const roomsPayload = (await roomsResponse.json()) as {
      rooms?: DemoServerRoom[];
    };
    const rooms = Array.isArray(roomsPayload.rooms) ? roomsPayload.rooms : [];

    serverHealth.set(health);
    serverMetrics.set(metrics);
    serverRooms.set(rooms);
    serverDiagnosticsError.set(null);
    appendDiagnosticEvent("info", "aves-node", "Server diagnostics refreshed", {
      connections: health.connections,
      rooms: health.rooms,
      participants: metrics.participants,
      storage: health.storage,
    });

    return { health, metrics, rooms };
  } catch (diagnosticsError) {
    const message =
      diagnosticsError instanceof Error
        ? diagnosticsError.message
        : String(diagnosticsError);
    serverDiagnosticsError.set(message);
    appendDiagnosticEvent("warn", "aves-node", "Server diagnostics failed", {
      error: message,
    });
    return null;
  }
}

function startServerDiagnosticsPolling(intervalMs = 5000): () => void {
  stopServerDiagnosticsPolling();
  void fetchServerDiagnostics();
  diagnosticsPollTimer = setInterval(() => {
    void fetchServerDiagnostics();
  }, intervalMs);

  return stopServerDiagnosticsPolling;
}

function stopServerDiagnosticsPolling(): void {
  if (diagnosticsPollTimer) {
    clearInterval(diagnosticsPollTimer);
    diagnosticsPollTimer = null;
  }
}

async function refreshPeerStats(): Promise<void> {
  if (!clientInstance || typeof clientInstance.getAllPeerStats !== "function") {
    return;
  }
  try {
    const stats = await clientInstance.getAllPeerStats();
    const map = new Map<string, AvesPeerStats>();
    stats.forEach((item) => map.set(item.peerId, item));
    peerStatsMap.set(map);
  } catch {
    // Ignore transient stats errors
  }
}

function startPeerStatsPolling(intervalMs = 3000): () => void {
  stopPeerStatsPolling();
  void refreshPeerStats();
  statsPollTimer = setInterval(() => {
    void refreshPeerStats();
  }, intervalMs);
  return stopPeerStatsPolling;
}

function stopPeerStatsPolling(): void {
  if (statsPollTimer) {
    clearInterval(statsPollTimer);
    statsPollTimer = null;
  }
}

async function createRoom(
  userId: string,
  userName: string,
  options?: CreateRoomOptions,
): Promise<string> {
  isConnecting.set(true);
  connectionState.set("connecting");
  error.set(null);
  currentUserId.set(userId);
  currentUserName.set(userName);

  try {
    const client = getClient();
    const newRoomId = options
      ? await client.createRoom(options)
      : await client.createRoom();
    if (options?.password) {
      await client.joinRoom(newRoomId, userId, userName, options.password);
    } else {
      await client.joinRoom(newRoomId, userId, userName);
    }
    roomId.set(newRoomId);
    connectionState.set("connected");
    appendDiagnosticEvent("info", "signaling", "Room created and joined", {
      roomId: newRoomId,
      userId,
      hasPassword: Boolean(options?.password),
    });
    return newRoomId;
  } catch (err) {
    const friendly = formatFriendlyError(err, ErrorMessages.CREATE_ROOM_FAILED);
    error.set(friendly);
    connectionState.set("failed");
    recordAvesError(err);
    throw err;
  } finally {
    isConnecting.set(false);
  }
}

async function joinRoom(
  targetRoomId: string,
  userId: string,
  userName: string,
  password?: string,
): Promise<void> {
  isConnecting.set(true);
  connectionState.set("connecting");
  error.set(null);
  currentUserId.set(userId);
  currentUserName.set(userName);

  try {
    const client = getClient();
    const existingParticipants =
      password !== undefined && password !== ""
        ? await client.joinRoom(targetRoomId, userId, userName, password)
        : await client.joinRoom(targetRoomId, userId, userName);
    participants.set(existingParticipants);
    roomId.set(targetRoomId);
    connectionState.set("connected");
    appendDiagnosticEvent("info", "signaling", "Room joined", {
      roomId: targetRoomId,
      userId,
      participants: existingParticipants.length,
    });

    existingParticipants.forEach((participant) => {
      updatePeerState(participant.id, {
        connectionState: "new",
        dataChannelState: "connecting",
        fileChannelState: "connecting",
      });
    });
  } catch (err) {
    const friendly = formatFriendlyError(err, ErrorMessages.JOIN_ROOM_FAILED);
    error.set(friendly);
    connectionState.set("failed");
    recordAvesError(err);
    throw err;
  } finally {
    isConnecting.set(false);
  }
}

async function leaveRoom(): Promise<void> {
  if (!clientInstance) {
    stopServerDiagnosticsPolling();
    stopPeerStatsPolling();
    resetState();
    return;
  }

  const instance = clientInstance;
  try {
    await instance.leaveRoom();
    appendDiagnosticEvent("info", "signaling", "Room left");
  } catch (err) {
    console.error("Error during room cleanup:", err);
    recordAvesError(err);
  } finally {
    try {
      instance.destroy();
    } catch {
      // Ignore secondary destroy errors
    }
    clientInstance = null;
    stopServerDiagnosticsPolling();
    stopPeerStatsPolling();
    resetState();
  }
}

async function startVoice(deviceId?: string): Promise<void> {
  const client = getClient();
  if (deviceId) {
    await client.startVoice({ deviceId });
  } else {
    await client.startVoice();
  }
  localAudioState.set(client.getLocalAudioState());
  appendDiagnosticEvent("info", "media", "Microphone started");
}

async function switchAudioDevice(deviceId: string): Promise<void> {
  const client = getClient();
  await client.switchAudioDevice(deviceId);
  localAudioState.set(client.getLocalAudioState());
  appendDiagnosticEvent("info", "media", "Microphone switched", { deviceId });
}

function stopVoice(): void {
  if (!clientInstance) {
    return;
  }

  clientInstance.stopVoice();
  localAudioState.set(clientInstance.getLocalAudioState());
  appendDiagnosticEvent("info", "media", "Microphone stopped");
}

function setMuted(muted: boolean): void {
  if (!clientInstance) {
    return;
  }

  clientInstance.setMuted(muted);
  localAudioState.set(clientInstance.getLocalAudioState());
  appendDiagnosticEvent("info", "media", muted ? "Microphone muted" : "Microphone unmuted");
}

function toggleMute(): void {
  setMuted(!get(localAudioState).muted);
}

// --- Video ---

async function startVideo(deviceId?: string): Promise<MediaStream> {
  const client = getClient();
  const constraints = deviceId
    ? { ...DEFAULT_VIDEO_CONSTRAINTS, deviceId }
    : DEFAULT_VIDEO_CONSTRAINTS;
  const stream = await client.startVideo(constraints);
  localVideoState.set(client.getLocalVideoState());
  cameraPreviewStream = stream;
  if (!get(screenShareState).active) {
    localPreviewStream.set(stream);
  }
  appendDiagnosticEvent("info", "media", "Camera started", {
    ...constraints,
  });
  return stream;
}

async function switchVideoDevice(deviceId: string): Promise<MediaStream> {
  const client = getClient();
  const stream = await client.switchVideoDevice(deviceId);
  localVideoState.set(client.getLocalVideoState());
  cameraPreviewStream = stream;
  if (!get(screenShareState).active) {
    localPreviewStream.set(stream);
  }
  appendDiagnosticEvent("info", "media", "Camera switched", { deviceId });
  return stream;
}

function stopVideo(): void {
  if (!clientInstance) {
    return;
  }

  clientInstance.stopVideo();
  localVideoState.set(clientInstance.getLocalVideoState());
  cameraPreviewStream = null;
  if (!get(screenShareState).active) {
    localPreviewStream.set(null);
  }
  appendDiagnosticEvent("info", "media", "Camera stopped");
}

function setVideoMuted(muted: boolean): void {
  if (!clientInstance) {
    return;
  }

  clientInstance.setVideoMuted(muted);
  localVideoState.set(clientInstance.getLocalVideoState());
  appendDiagnosticEvent("info", "media", muted ? "Camera muted" : "Camera unmuted");
}

function toggleVideoMute(): void {
  setVideoMuted(!get(localVideoState).muted);
}

// --- Screen Share ---

async function startScreenShare(includeAudio = false): Promise<MediaStream> {
  const client = getClient();
  const stream = includeAudio
    ? await client.startScreenShare({ audio: true })
    : await client.startScreenShare();
  screenShareState.set(client.getScreenShareState());
  localPreviewStream.set(stream);
  appendDiagnosticEvent("info", "media", "Screen share started");
  return stream;
}

function stopScreenShare(): void {
  if (!clientInstance) {
    return;
  }

  clientInstance.stopScreenShare();
  screenShareState.set(clientInstance.getScreenShareState());
  localVideoState.set(clientInstance.getLocalVideoState());
  localPreviewStream.set(get(localVideoState).active ? cameraPreviewStream : null);
  appendDiagnosticEvent("info", "media", "Screen share stopped");
}

async function sendFile(file: File, peerId?: string): Promise<void> {
  const client = getClient();
  await client.sendFile(file, {
    peerId,
    fileName: file.name,
    mimeType: file.type || "application/octet-stream",
    lastModified: file.lastModified,
    chunkSize: FILE_CHUNK_SIZE,
  });
}

function cancelFileTransfer(peerId: string, transferId?: string): boolean {
  if (!clientInstance || typeof clientInstance.cancelFileTransfer !== "function") {
    return false;
  }
  return clientInstance.cancelFileTransfer(peerId, transferId);
}

function clearCompletedTransfers(): void {
  fileTransfers.update((items) =>
    items.filter((item) => item.status === "in-progress"),
  );
}

function resetState(): void {
  roomId.set(null);
  participants.set([]);
  currentUserId.set("");
  currentUserName.set("");
  error.set(null);
  connectionState.set("disconnected");
  peerStates.set(new Map());
  localAudioState.set(DEFAULT_AUDIO_STATE);
  localVideoState.set(DEFAULT_VIDEO_STATE);
  screenShareState.set(DEFAULT_SCREEN_SHARE_STATE);
  remoteAudioStreams.set(new Map());
  remoteVideoStreams.set(new Map());
  remoteMutedTracks.set(new Map());
  peerStatsMap.set(new Map());
  fileTransfers.set([]);
  pendingIncomingFiles.set([]);
  localPreviewStream.set(null);
  serverHealth.set(null);
  serverMetrics.set(null);
  serverRooms.set([]);
  serverDiagnosticsError.set(null);
  lastAvesError.set(null);
  diagnosticEvents.set([]);
  cameraPreviewStream = null;
}

export const avesService = {
  roomId,
  participants,
  currentUserId,
  currentUserName,
  isConnecting,
  error,
  client,
  connectionState,
  peerStates,
  peerStatsMap,
  localAudioState,
  localVideoState,
  screenShareState,
  remoteAudioStreams,
  remoteVideoStreams,
  remoteMutedTracks,
  fileTransfers,
  pendingIncomingFiles,
  autoAcceptSmallFiles,
  localPreviewStream,
  serverHealth,
  serverMetrics,
  serverRooms,
  serverDiagnosticsError,
  lastAvesError,
  diagnosticEvents,
  sdkVersions: SDK_VERSIONS,
  createRoom,
  joinRoom,
  leaveRoom,
  getClient,
  isClientInitialized,
  startVoice,
  switchAudioDevice,
  stopVoice,
  setMuted,
  toggleMute,
  startVideo,
  switchVideoDevice,
  stopVideo,
  setVideoMuted,
  toggleVideoMute,
  startScreenShare,
  stopScreenShare,
  sendFile,
  cancelFileTransfer,
  clearCompletedTransfers,
  fetchServerDiagnostics,
  startServerDiagnosticsPolling,
  stopServerDiagnosticsPolling,
  refreshPeerStats,
  startPeerStatsPolling,
  stopPeerStatsPolling,
} as const;

export { ErrorMessages };
