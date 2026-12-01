/**
 * Parse room ID from a full URL, invite link, `/room/<id>` path, `?room=`/`?roomId=` query,
 * or raw room ID string.
 */
export function parseRoomIdFromUrl(input: string | URL): string | null {
  try {
    if (typeof input === "string") {
      const trimmed = input.trim();
      if (!trimmed) return null;

      // Support raw room ID directly (e.g. "room-abc123")
      if (!trimmed.includes("/") && !trimmed.includes("?") && !trimmed.includes("://")) {
        return trimmed;
      }

      // Support relative path "/room/abc" or "?room=abc"
      const urlObj =
        trimmed.startsWith("http://") || trimmed.startsWith("https://")
          ? new URL(trimmed)
          : new URL(trimmed, "http://localhost");
      return extractRoomId(urlObj);
    }

    return extractRoomId(input);
  } catch {
    return null;
  }
}

function extractRoomId(urlObj: URL): string | null {
  const fromQuery =
    urlObj.searchParams.get("roomId") ?? urlObj.searchParams.get("room");
  if (fromQuery && fromQuery.trim()) {
    return fromQuery.trim();
  }

  const pathMatch = urlObj.pathname.match(/^\/room\/([^/?#]+)/);
  if (pathMatch?.[1]) {
    try {
      return decodeURIComponent(pathMatch[1]).trim() || null;
    } catch {
      return pathMatch[1].trim() || null;
    }
  }

  return null;
}

/**
 * Generate clean invite link for a room (never embeds host userId/userName).
 */
export function generateInviteLink(roomId: string, baseUrl?: string): string {
  if (!roomId || !roomId.trim()) {
    throw new Error("Room ID cannot be empty");
  }

  const base = baseUrl || window.location.origin;
  const url = new URL(`/room/${encodeURIComponent(roomId.trim())}`, base);
  return url.toString();
}

export function isValidMessage(content: string): boolean {
  return typeof content === "string" && content.trim().length > 0;
}

function randomHex(byteLength: number): string {
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const bytes = new Uint8Array(byteLength);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return Math.random().toString(36).slice(2, 11);
}

export function generateMessageId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `msg-${globalThis.crypto.randomUUID()}`;
  }
  return `msg-${Date.now()}-${randomHex(6)}`;
}

export function generateUserId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `user-${globalThis.crypto.randomUUID().slice(0, 12)}`;
  }
  return `user-${Date.now()}-${randomHex(6)}`;
}

export function formatTimestamp(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp < 0) {
    return "00:00";
  }

  const date = new Date(timestamp);
  const hours = date.getHours().toString().padStart(2, "0");
  const minutes = date.getMinutes().toString().padStart(2, "0");
  return `${hours}:${minutes}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unitIndex]}`;
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  return `${formatBytes(bytesPerSecond)}/s`;
}

/**
 * Copy text to clipboard with fallback for non-HTTPS LAN environments.
 */
export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }

  if (typeof document === "undefined") {
    return false;
  }

  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export interface SessionJoinCredentials {
  roomId: string;
  userId: string;
  userName: string;
  password?: string;
  isCreator?: boolean;
}

const SESSION_CREDENTIALS_PREFIX = "aves:room-session:";

export function saveRoomSessionCredentials(creds: SessionJoinCredentials): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.setItem(
      `${SESSION_CREDENTIALS_PREFIX}${creds.roomId}`,
      JSON.stringify(creds),
    );
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
}

export function readRoomSessionCredentials(
  roomId: string,
): SessionJoinCredentials | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    const raw = sessionStorage.getItem(`${SESSION_CREDENTIALS_PREFIX}${roomId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SessionJoinCredentials>;
    if (
      typeof parsed.userId === "string" &&
      typeof parsed.userName === "string" &&
      parsed.userName.trim().length > 0
    ) {
      return {
        roomId,
        userId: parsed.userId,
        userName: parsed.userName.trim(),
        password: typeof parsed.password === "string" ? parsed.password : undefined,
        isCreator: Boolean(parsed.isCreator),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function clearRoomSessionCredentials(roomId: string): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    sessionStorage.removeItem(`${SESSION_CREDENTIALS_PREFIX}${roomId}`);
  } catch {
    // Ignore
  }
}

const FRIENDLY_ERROR_BY_CODE: Record<string, string> = {
  ROOM_NOT_FOUND: "房间不存在或已关闭，请核对房间号后重试",
  ROOM_FULL: "房间人数已满，暂时无法加入",
  INVALID_PASSWORD: "房间密码错误，请重新输入",
  INVALID_RECONNECT_TOKEN: "重连凭证已失效，请重新加入房间",
  RATE_LIMITED: "操作过于频繁，请稍候片刻再试",
  UNAUTHORIZED: "身份认证失败或无权执行该操作",
  MAX_ROOMS_REACHED: "服务器房间数已达上限，请稍后再试",
  MESSAGE_TOO_LARGE: "消息内容超出大小限制",
  FILE_SIZE_EXCEEDED: "文件大小超过单文件上限（100 MB）",
  FILE_TRANSFER_CANCELLED: "文件传输已取消",
  FILE_TRANSFER_REJECTED: "对方已拒收该文件",
  FILE_TRANSFER_INTEGRITY_FAILED: "文件完整性校验失败，请重新发送",
  FILE_CHANNEL_NOT_READY: "暂无已建立 P2P 文件通道的在线成员",
  MESSAGE_CHANNEL_NOT_READY: "暂无已建立连接的在线成员",
  SIGNALING_CONNECTION_FAILED: "无法连接到信令服务器，请检查网络或服务状态",
  SIGNALING_DISCONNECTED: "与信令服务器的连接已断开，正在尝试重连",
  SIGNALING_REQUEST_TIMEOUT: "信令服务器响应超时，请稍后重试",
  ALREADY_JOINED: "您已加入房间，请先离开当前房间再重试",
  MEDIA_NOT_AVAILABLE: "当前浏览器或环境不支持音视频采集（需 HTTPS 或 localhost）",
  MEDIA_CAPTURE_FAILED: "无法获取音视频轨道，请检查设备状态",
};

export function formatFriendlyError(err: unknown, fallback = "操作失败，请稍后重试"): string {
  if (!err) return fallback;

  const maybeObj = err as { code?: string; name?: string; message?: string };
  if (typeof maybeObj.code === "string" && FRIENDLY_ERROR_BY_CODE[maybeObj.code]) {
    return FRIENDLY_ERROR_BY_CODE[maybeObj.code];
  }

  const domName = maybeObj.name;
  if (domName === "NotAllowedError" || domName === "PermissionDeniedError") {
    return "权限被拒绝：请在浏览器地址栏允许麦克风/摄像头/屏幕共享权限后重试";
  }
  if (domName === "NotFoundError" || domName === "DevicesNotFoundError") {
    return "未检测到可用的麦克风或摄像头设备，请检查硬件连接";
  }
  if (domName === "NotReadableError" || domName === "TrackStartError") {
    return "音视频设备正被其他应用占用，请关闭占用程序后重试";
  }
  if (domName === "OverconstrainedError") {
    return "当前摄像头不支持请求的分辨率参数，请切换设备后重试";
  }
  if (domName === "AbortError") {
    return "操作已取消";
  }

  if (typeof maybeObj.message === "string" && maybeObj.message.trim()) {
    return maybeObj.message;
  }
  return fallback;
}
