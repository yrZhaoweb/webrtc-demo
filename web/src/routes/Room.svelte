<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { navigate } from 'svelte-routing';
  import { avesService, MAX_FILE_SIZE_BYTES, type DemoFileTransfer } from '../services/avesService';
  import { createChat, type ChatService } from '../lib/chat';
  import {
    createHistoryRequestEnvelope,
    createHistorySnapshotEnvelope,
    createMediaStateEnvelope,
    createRoomDissolvedEnvelope,
    isRoomEnvelope,
    type MediaStatePayload,
  } from '../lib/roomProtocol';
  import { errorStore } from '../lib/stores';
  import type { ChatMessage } from '../lib/types';
  import {
    clearRoomSessionCredentials,
    copyTextWithFallback,
    formatBytes,
    formatFriendlyError,
    formatSpeed,
    formatTimestamp,
    generateInviteLink,
    generateUserId,
    isValidMessage,
    readRoomSessionCredentials,
    saveRoomSessionCredentials,
  } from '../utils';
  import ConnectionStatus from '../components/ConnectionStatus.svelte';
  import ValidationConsole from '../components/ValidationConsole.svelte';

  export let roomId: string;

  const {
    participants,
    currentUserId,
    currentUserName,
    isConnecting,
    error,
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
    joinRoom,
    leaveRoom,
    getClient,
    isClientInitialized,
    startVoice,
    switchAudioDevice,
    stopVoice,
    toggleMute,
    startVideo,
    switchVideoDevice,
    stopVideo,
    toggleVideoMute,
    startScreenShare,
    stopScreenShare,
    sendFile,
    cancelFileTransfer,
    clearCompletedTransfers,
    startServerDiagnosticsPolling,
    stopServerDiagnosticsPolling,
    startPeerStatsPolling,
    stopPeerStatsPolling,
  } = avesService;

  let chatService: ChatService | null = null;
  let messages: ChatMessage[] = [];
  let messageInput = '';
  let messageListElement: HTMLDivElement | null = null;
  let textareaElement: HTMLTextAreaElement | null = null;

  let showNameModal = false;
  let joinUserName = '';
  let joinPassword = '';
  let joinModalError: string | null = null;
  let joinNameInputEl: HTMLInputElement | null = null;
  let joinPasswordInputEl: HTMLInputElement | null = null;

  let copySuccess = false;
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  let selectedFile: File | null = null;
  let selectedPeerId = '';
  let isSendingFile = false;
  let isDraggingFile = false;
  let fileInputElement: HTMLInputElement | null = null;

  let audioPending = false;
  let videoPending = false;
  let screenPending = false;
  let audioDevices: MediaDeviceInfo[] = [];
  let videoDevices: MediaDeviceInfo[] = [];
  let selectedAudioDeviceId = '';
  let selectedVideoDeviceId = '';
  let showAudioMenu = false;
  let showVideoMenu = false;
  let autoplayBlocked = false;
  const blockedAudioElements = new Set<HTMLAudioElement>();

  let spotlightId: string | null = null;
  let showDiagnostics = false;
  let mobileActiveView: 'stage' | 'collab' = 'stage';
  let showMembersExpanded = false;
  let unreadCount = 0;
  let isAtBottom = true;

  let isHost = false;
  let roomHostId = '';
  let roomHostName = '';
  let showDissolveConfirm = false;
  let dissolvedNotice: string | null = null;
  let remoteMediaStates = new Map<string, MediaStatePayload>();

  let unsubscribeMessages: (() => void) | null = null;
  let stopDiagnosticsPolling: (() => void) | null = null;
  let stopStatsPolling: (() => void) | null = null;
  let isLeavingRoom = false;

  const syncedPeers = new Set<string>();

  type MessageSegment = { type: 'text' | 'link'; value: string };
  const URL_SPLIT_REGEX = /(https?:\/\/[^\s<>"']+)/g;

  function splitMessageLinks(content: string): MessageSegment[] {
    if (!content) return [];
    const parts = content.split(URL_SPLIT_REGEX);
    return parts
      .filter((part) => part.length > 0)
      .map((part) => ({
        type: /^https?:\/\//i.test(part) ? 'link' : 'text',
        value: part,
      }));
  }

  function avatarInitial(name: string): string {
    const trimmed = name.trim();
    return trimmed ? trimmed.slice(0, 1).toUpperCase() : '?';
  }

  function attachStream(node: HTMLMediaElement, stream: MediaStream | null) {
    const apply = (nextStream: MediaStream | null) => {
      if (node.srcObject !== nextStream) {
        node.srcObject = nextStream;
      }
      if (nextStream && node.tagName === 'AUDIO') {
        const playPromise = node.play?.();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch((err: unknown) => {
            const name = (err as { name?: string })?.name;
            if (name === 'NotAllowedError') {
              blockedAudioElements.add(node as HTMLAudioElement);
              autoplayBlocked = true;
            }
          });
        }
      }
    };

    apply(stream);
    return {
      update(nextStream: MediaStream | null) {
        apply(nextStream);
      },
      destroy() {
        blockedAudioElements.delete(node as HTMLAudioElement);
        node.srcObject = null;
      },
    };
  }

  async function resumeBlockedAudio() {
    for (const el of Array.from(blockedAudioElements)) {
      try {
        await el.play();
        blockedAudioElements.delete(el);
      } catch {
        // Ignore if still blocked
      }
    }
    if (blockedAudioElements.size === 0) {
      autoplayBlocked = false;
      errorStore.showSuccess('已恢复通话声音播放');
    }
  }

  function handleMessageScroll() {
    if (!messageListElement) return;
    const distance =
      messageListElement.scrollHeight -
      messageListElement.scrollTop -
      messageListElement.clientHeight;
    isAtBottom = distance < 72;
    if (isAtBottom) {
      unreadCount = 0;
    }
  }

  async function scrollToBottom(force = false) {
    await tick();
    if (!messageListElement) return;
    if (force || isAtBottom) {
      messageListElement.scrollTop = messageListElement.scrollHeight;
      isAtBottom = true;
      unreadCount = 0;
    }
  }

  $: openDataChannelPeers = Array.from($peerStates.values()).filter(
    (peer) => peer.dataChannelState === 'open',
  );
  $: openFileChannelPeers = Array.from($peerStates.values()).filter(
    (peer) => peer.fileChannelState === 'open' || peer.dataChannelState === 'open',
  );
  $: totalTiles = 1 + $participants.length;
  $: stageGridClass =
    totalTiles === 1
      ? 'grid-1'
      : totalTiles === 2
        ? 'grid-2'
        : totalTiles <= 4
          ? 'grid-4'
          : 'grid-many';

  $: if (selectedPeerId && !$participants.some((p) => p.id === selectedPeerId)) {
    selectedPeerId = '';
  }

  function isRemoteVideoVisible(peerId: string): boolean {
    const stream = $remoteVideoStreams.get(peerId);
    if (!stream) return false;
    const signaled = remoteMediaStates.get(peerId);
    if (signaled && !signaled.videoActive && !signaled.screenSharing) {
      return false;
    }
    if (signaled?.videoMuted && !signaled.screenSharing) {
      return false;
    }
    const trackMuted = $remoteMutedTracks.get(peerId)?.videoMuted;
    if (trackMuted && !signaled?.videoActive && !signaled?.screenSharing) {
      return false;
    }
    return true;
  }

  function currentLocalMediaPayload(): Omit<MediaStatePayload, 'updatedAt'> {
    return {
      audioActive: $localAudioState.active,
      audioMuted: $localAudioState.muted,
      videoActive: $localVideoState.active,
      videoMuted: $localVideoState.muted,
      screenSharing: $screenShareState.active,
    };
  }

  function broadcastLocalMediaState(targetPeerId?: string) {
    if (!isClientInitialized()) return;
    const client = getClient();
    const envelope = createMediaStateEnvelope(currentLocalMediaPayload());
    try {
      if (targetPeerId) {
        client.sendMessageToPeer(targetPeerId, envelope);
      } else {
        client.sendMessage(envelope);
      }
    } catch {
      // Peer channel may not be open yet; will resync on open.
    }
  }

  function handleDataChannelOpen(peerId: string, state: RTCDataChannelState) {
    if (state !== 'open') return;
    broadcastLocalMediaState(peerId);

    if (!syncedPeers.has(peerId)) {
      syncedPeers.add(peerId);
      if (isHost) {
        sendHistorySnapshotToPeer(peerId);
      } else if ($currentUserId && $currentUserName) {
        try {
          getClient().sendMessageToPeer(
            peerId,
            createHistoryRequestEnvelope($currentUserId, $currentUserName),
          );
        } catch {
          // Ignore transient send failure
        }
      }
    }
  }

  function sendHistorySnapshotToPeer(peerId: string) {
    if (!chatService || !isClientInitialized()) return;
    const hostId = roomHostId || $currentUserId;
    const hostName = roomHostName || $currentUserName;
    if (!hostId) return;
    try {
      getClient().sendMessageToPeer(
        peerId,
        createHistorySnapshotEnvelope(hostId, hostName, true, chatService.getMessages()),
      );
    } catch {
      // Ignore if peer already closed
    }
  }

  function handleRoomMessage(peerId: string, message: unknown) {
    if (!isRoomEnvelope(message)) return;

    if (message.kind === 'media-state') {
      remoteMediaStates = new Map(remoteMediaStates);
      remoteMediaStates.set(peerId, message.payload);
      return;
    }

    if (message.kind === 'history-request') {
      if (isHost || (roomHostId && chatService && chatService.getMessages().length > 0)) {
        sendHistorySnapshotToPeer(peerId);
      }
      return;
    }

    if (message.kind === 'history-snapshot') {
      // Only accept host identity if not yet initialized (prevents mid-call host spoofing).
      if (!roomHostId && message.payload.hostId) {
        roomHostId = message.payload.hostId;
        roomHostName = message.payload.hostName;
        isHost = roomHostId === $currentUserId;
      }
      chatService?.hydrateMessages(message.payload.history);
      return;
    }

    if (message.kind === 'room-dissolved') {
      // Security: only honor dissolve command from the authenticated host peerId.
      if (roomHostId && peerId !== roomHostId) {
        return;
      }
      dissolvedNotice = message.payload.reason || `${message.payload.hostName || '房主'}已结束本次会议`;
      void leaveRoom();
    }
  }

  function handleUserJoined(user: { id: string; name: string }) {
    chatService?.addSystemMessage(`${user.name} 加入了协作室`);
  }

  function handleUserLeft(userId: string) {
    syncedPeers.delete(userId);
    if (remoteMediaStates.has(userId)) {
      remoteMediaStates = new Map(remoteMediaStates);
      remoteMediaStates.delete(userId);
    }
    if (spotlightId === userId) {
      spotlightId = null;
    }
    const leftName = $participants.find((p) => p.id === userId)?.name || '成员';
    chatService?.addSystemMessage(`${leftName} 离开了协作室`);
  }

  function setupChatAndRoomEvents(isCreatorHint = false) {
    const client = getClient();
    const userId = $currentUserId;
    const userName = $currentUserName;

    if (!userId || !userName) return;

    isHost = isCreatorHint || $participants.length === 0;
    if (isHost) {
      roomHostId = userId;
      roomHostName = userName;
    }

    chatService = createChat(client, userId, userName);
    let previousCount = 0;
    unsubscribeMessages = chatService.messages.subscribe((msgs) => {
      const added = msgs.length > previousCount;
      const lastMsg = msgs[msgs.length - 1];
      previousCount = msgs.length;
      messages = msgs;
      if (added) {
        const isSelf = lastMsg?.senderId === $currentUserId;
        if (isSelf || isAtBottom) {
          void scrollToBottom(true);
        } else {
          unreadCount += 1;
        }
      }
    });

    client.on('userJoined', handleUserJoined);
    client.on('userLeft', handleUserLeft);
    client.on('message', handleRoomMessage);
    client.on('dataChannelStateChange', handleDataChannelOpen);

    // Sync any already-open channels (e.g. if creator navigated immediately after join).
    for (const peer of $peerStates.values()) {
      if (peer.dataChannelState === 'open') {
        handleDataChannelOpen(peer.peerId, 'open');
      }
    }

    stopStatsPolling = startPeerStatsPolling(3000);
  }

  async function refreshDevices() {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) {
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      audioDevices = devices.filter((d) => d.kind === 'audioinput');
      videoDevices = devices.filter((d) => d.kind === 'videoinput');
    } catch {
      // Ignore permission restrictions before capture
    }
  }

  async function toggleDiagnosticsPanel() {
    showDiagnostics = !showDiagnostics;
    if (showDiagnostics) {
      stopDiagnosticsPolling = startServerDiagnosticsPolling(5000);
    } else {
      stopDiagnosticsPolling?.();
      stopDiagnosticsPolling = null;
      stopServerDiagnosticsPolling();
    }
  }

  onMount(async () => {
    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('debug') === '1') {
      void toggleDiagnosticsPanel();
    }

    // 1. Creator or lobby-joined user already connected in memory
    if (isClientInitialized() && $currentUserName && $currentUserId) {
      const saved = readRoomSessionCredentials(roomId);
      setupChatAndRoomEvents(Boolean(saved?.isCreator));
      void refreshDevices();
      return;
    }

    // 2. Session credentials passed via sessionStorage from Home.svelte (clean URL, no userId leak)
    const sessionCreds = readRoomSessionCredentials(roomId);
    if (sessionCreds) {
      try {
        await joinRoom(
          roomId,
          sessionCreds.userId,
          sessionCreds.userName,
          sessionCreds.password,
        );
        setupChatAndRoomEvents(Boolean(sessionCreds.isCreator));
        void refreshDevices();
        return;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        joinUserName = sessionCreds.userName;
        joinPassword = '';
        joinModalError = formatFriendlyError(err, '加入房间失败，请重试');
        showNameModal = true;
        await tick();
        if (code === 'INVALID_PASSWORD') {
          joinPasswordInputEl?.focus();
        } else {
          joinNameInputEl?.focus();
        }
        return;
      }
    }

    // 3. Direct invite link visitor: prompt for display name & optional room password
    showNameModal = true;
    await tick();
    joinNameInputEl?.focus();
  });

  onDestroy(() => {
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
    stopDiagnosticsPolling?.();
    stopDiagnosticsPolling = null;
    stopStatsPolling?.();
    stopStatsPolling = null;
    stopServerDiagnosticsPolling();
    stopPeerStatsPolling();

    if (isClientInitialized()) {
      const client = getClient();
      client.off('userJoined', handleUserJoined);
      client.off('userLeft', handleUserLeft);
      client.off('message', handleRoomMessage);
      client.off('dataChannelStateChange', handleDataChannelOpen);
    }

    unsubscribeMessages?.();
    chatService?.destroy();
    if (!isLeavingRoom) {
      void leaveRoom();
    }
  });

  async function handleJoinWithName() {
    const name = joinUserName.trim();
    if (!name || $isConnecting) return;

    joinModalError = null;
    const userId = generateUserId();
    try {
      await joinRoom(roomId, userId, name, joinPassword || undefined);
      saveRoomSessionCredentials({
        roomId,
        userId,
        userName: name,
        password: joinPassword || undefined,
        isCreator: false,
      });
      showNameModal = false;
      setupChatAndRoomEvents(false);
      void refreshDevices();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      joinModalError = formatFriendlyError(err, '加入房间失败');
      if (code === 'INVALID_PASSWORD') {
        joinPassword = '';
        await tick();
        joinPasswordInputEl?.focus();
      }
    }
  }

  async function copyInviteLink() {
    const inviteLink = generateInviteLink(roomId);
    const copied = await copyTextWithFallback(inviteLink);
    if (copied) {
      copySuccess = true;
      errorStore.showSuccess('已复制房间邀请链接');
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copySuccess = false;
      }, 2000);
    } else {
      errorStore.showWarning(`请手动复制链接：${inviteLink}`);
    }
  }

  function handleSendMessage() {
    if (!isValidMessage(messageInput) || !chatService) return;
    chatService.sendMessage(messageInput);
    messageInput = '';
    if (textareaElement) {
      textareaElement.style.height = 'auto';
    }
  }

  function handleComposerKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      handleSendMessage();
    }
  }

  function autoResizeTextarea() {
    if (!textareaElement) return;
    textareaElement.style.height = 'auto';
    textareaElement.style.height = `${Math.min(textareaElement.scrollHeight, 120)}px`;
  }

  async function handleToggleVoice() {
    if (audioPending) return;
    audioPending = true;
    showAudioMenu = false;
    try {
      if ($localAudioState.active) {
        stopVoice();
        chatService?.addSystemMessage('已关闭麦克风');
      } else {
        await startVoice(selectedAudioDeviceId || undefined);
        await refreshDevices();
        chatService?.addSystemMessage('已开启麦克风');
      }
      broadcastLocalMediaState();
    } catch (err) {
      errorStore.showError(formatFriendlyError(err, '无法开启麦克风'));
    } finally {
      audioPending = false;
    }
  }

  function handleToggleMute() {
    toggleMute();
    broadcastLocalMediaState();
  }

  async function handleSwitchAudioDevice(deviceId: string) {
    selectedAudioDeviceId = deviceId;
    showAudioMenu = false;
    if (!$localAudioState.active) {
      await handleToggleVoice();
      return;
    }
    try {
      await switchAudioDevice(deviceId);
      errorStore.showSuccess('已切换麦克风设备');
    } catch (err) {
      errorStore.showError(formatFriendlyError(err, '切换麦克风设备失败'));
    }
  }

  async function handleToggleVideo() {
    if (videoPending) return;
    videoPending = true;
    showVideoMenu = false;
    try {
      if ($localVideoState.active) {
        stopVideo();
      } else {
        await startVideo(selectedVideoDeviceId || undefined);
        await refreshDevices();
      }
      broadcastLocalMediaState();
    } catch (err) {
      errorStore.showError(formatFriendlyError(err, '无法开启摄像头'));
    } finally {
      videoPending = false;
    }
  }

  function handleToggleVideoMute() {
    toggleVideoMute();
    broadcastLocalMediaState();
  }

  async function handleSwitchVideoDevice(deviceId: string) {
    selectedVideoDeviceId = deviceId;
    showVideoMenu = false;
    if (!$localVideoState.active) {
      await handleToggleVideo();
      return;
    }
    try {
      await switchVideoDevice(deviceId);
      errorStore.showSuccess('已切换摄像头设备');
    } catch (err) {
      errorStore.showError(formatFriendlyError(err, '切换摄像头设备失败'));
    }
  }

  async function handleToggleScreenShare() {
    if (screenPending) return;
    screenPending = true;
    try {
      if ($screenShareState.active) {
        stopScreenShare();
      } else {
        await startScreenShare(false);
      }
      broadcastLocalMediaState();
    } catch (err) {
      const name = (err as { name?: string })?.name;
      if (name !== 'AbortError' && name !== 'NotAllowedError') {
        errorStore.showError(formatFriendlyError(err, '无法开启屏幕共享'));
      } else if (name === 'NotAllowedError') {
        errorStore.showInfo('已取消屏幕共享授权');
      }
    } finally {
      screenPending = false;
    }
  }

  function selectFile(file: File | null) {
    if (!file) {
      selectedFile = null;
      return;
    }
    if (file.size > MAX_FILE_SIZE_BYTES) {
      errorStore.showError(`文件 "${file.name}" 超过 100 MB 单文件限制`);
      selectedFile = null;
      if (fileInputElement) fileInputElement.value = '';
      return;
    }
    selectedFile = file;
  }

  function handleFileChange(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    selectFile(input.files?.[0] ?? null);
  }

  function handleDropFile(event: DragEvent) {
    event.preventDefault();
    isDraggingFile = false;
    const file = event.dataTransfer?.files?.[0] ?? null;
    selectFile(file);
  }

  async function handleSendFile() {
    if (!selectedFile || isSendingFile) return;

    if (openFileChannelPeers.length === 0) {
      errorStore.showWarning('暂无已建立 P2P 文件通道的在线成员，请等待他人加入');
      return;
    }

    isSendingFile = true;
    try {
      await sendFile(selectedFile, selectedPeerId || undefined);
      errorStore.showSuccess(`文件 "${selectedFile.name}" 发送完成`);
      selectedFile = null;
      if (fileInputElement) {
        fileInputElement.value = '';
      }
    } catch (err) {
      errorStore.showError(formatFriendlyError(err, '文件发送失败'));
    } finally {
      isSendingFile = false;
    }
  }

  function handleCancelTransfer(transfer: DemoFileTransfer) {
    const cancelled = cancelFileTransfer(transfer.peerId, transfer.transferId);
    if (cancelled) {
      errorStore.showInfo(`已取消传输 "${transfer.name}"`);
    }
  }

  function downloadFile(transfer: DemoFileTransfer) {
    if (!transfer.blob) return;
    const objectUrl = URL.createObjectURL(transfer.blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = transfer.name;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  }

  function transferStatusLabel(status: DemoFileTransfer['status']): string {
    switch (status) {
      case 'in-progress':
        return '传输中';
      case 'completed':
        return '已完成';
      case 'cancelled':
        return '已取消';
      case 'failed':
      default:
        return '失败';
    }
  }

  function toggleFullscreenTile(elementId: string) {
    const el = document.getElementById(elementId);
    if (!el) return;
    if (document.fullscreenElement === el) {
      void document.exitFullscreen?.();
    } else {
      void el.requestFullscreen?.();
    }
  }

  function handleLeaveClick() {
    if (isHost && $participants.length > 0) {
      showDissolveConfirm = true;
      return;
    }
    void leaveRoomAndNavigateHome();
  }

  async function confirmDissolveRoom() {
    if (isClientInitialized() && roomHostId) {
      try {
        getClient().sendMessage(
          createRoomDissolvedEnvelope(
            roomHostId,
            roomHostName || $currentUserName || '房主',
            `${roomHostName || $currentUserName || '房主'}已结束本次协作会话`,
          ),
        );
      } catch {
        // Ignore send errors on closing
      }
    }
    showDissolveConfirm = false;
    await leaveRoomAndNavigateHome();
  }

  async function leaveRoomAndNavigateHome() {
    isLeavingRoom = true;
    clearRoomSessionCredentials(roomId);
    await leaveRoom();
    navigate('/');
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (showAudioMenu) showAudioMenu = false;
    if (showVideoMenu) showVideoMenu = false;
    if (showDissolveConfirm) showDissolveConfirm = false;
    if (showDiagnostics) void toggleDiagnosticsPanel();
  }
</script>

<svelte:window on:keydown={handleWindowKeydown} />

<div class="room">
  <!-- Entry modal for direct invite links or password retry -->
  {#if showNameModal}
    <div class="modal-overlay" role="presentation">
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="join-modal-title"
      >
        <h2 id="join-modal-title">加入协作室</h2>
        <p class="modal-subtitle">房间号：<code title={roomId}>{roomId}</code></p>

        <form class="modal-form" on:submit|preventDefault={() => void handleJoinWithName()}>
          <label class="modal-label" for="modal-join-name">您的昵称</label>
          <input
            id="modal-join-name"
            bind:this={joinNameInputEl}
            bind:value={joinUserName}
            type="text"
            maxlength="40"
            placeholder="请输入您的名字"
            class="modal-input"
            on:keydown={(e) => {
              if (e.key === 'Enter' && !e.isComposing) {
                e.preventDefault();
                void handleJoinWithName();
              }
            }}
          />

          <label class="modal-label" for="modal-join-password">房间密码（如房间已加密）</label>
          <input
            id="modal-join-password"
            bind:this={joinPasswordInputEl}
            bind:value={joinPassword}
            type="password"
            maxlength="64"
            placeholder="无密码请留空"
            class="modal-input"
            autocomplete="current-password"
          />

          {#if joinModalError}
            <div class="modal-error" role="alert">{joinModalError}</div>
          {/if}

          <div class="modal-actions">
            <button
              type="button"
              class="btn-secondary"
              on:click={() => navigate('/')}
              disabled={$isConnecting}
            >
              返回首页
            </button>
            <button
              type="submit"
              class="btn-primary"
              disabled={!joinUserName.trim() || $isConnecting}
            >
              {$isConnecting ? '加入中…' : '加入房间'}
            </button>
          </div>
        </form>
      </div>
    </div>
  {/if}

  {#if showDissolveConfirm}
    <div class="modal-overlay" role="presentation">
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="leave-modal-title"
      >
        <h2 id="leave-modal-title">离开协作室</h2>
        <p class="modal-subtitle">
          当前还有 {$participants.length} 位成员在线，您可以选择仅自己离开，或结束全员会议。
        </p>
        <div class="modal-actions">
          <button type="button" class="btn-secondary" on:click={() => (showDissolveConfirm = false)}>
            取消
          </button>
          <button type="button" class="btn-secondary" on:click={() => void leaveRoomAndNavigateHome()}>
            仅自己离开
          </button>
          <button type="button" class="btn-danger" on:click={() => void confirmDissolveRoom()}>
            结束并解散
          </button>
        </div>
      </div>
    </div>
  {/if}

  {#if dissolvedNotice}
    <div class="modal-overlay" role="presentation">
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dissolved-modal-title"
      >
        <h2 id="dissolved-modal-title">协作会话已结束</h2>
        <p class="modal-subtitle">{dissolvedNotice}</p>
        <div class="modal-actions">
          <button type="button" class="btn-primary" on:click={() => void leaveRoomAndNavigateHome()}>
            返回首页
          </button>
        </div>
      </div>
    </div>
  {/if}

  <!-- Top Header Bar -->
  <header class="room-header">
    <div class="header-left">
      <div class="brand-dot" aria-hidden="true">A</div>
      <div class="room-meta">
        <span class="room-title" title={roomId}>{roomId}</span>
        <span class="room-count-pill">{totalTiles} 人在线</span>
      </div>
      <button
        type="button"
        class="header-btn"
        on:click={() => void copyInviteLink()}
        aria-label="复制邀请链接"
      >
        {copySuccess ? '✓ 已复制链接' : '复制邀请链接'}
      </button>
    </div>

    <div class="header-actions">
      <ConnectionStatus />
      <button
        type="button"
        class="header-btn"
        class:active-toggle={showDiagnostics}
        data-testid="diagnostics-toggle"
        aria-expanded={showDiagnostics}
        on:click={() => void toggleDiagnosticsPanel()}
      >
        {showDiagnostics ? '收起诊断台' : '诊断台'}
      </button>
      <button type="button" class="leave-btn" on:click={handleLeaveClick}>
        离开房间
      </button>
    </div>
  </header>

  <!-- Non-blocking reconnect or error banners -->
  {#if $connectionState === 'reconnecting'}
    <div class="status-strip strip-warn" role="status">
      <span>信令连接暂时中断，正在自动重连并恢复会话…</span>
    </div>
  {:else if $error && !showNameModal}
    <div class="status-strip strip-error" role="alert">
      <span>{$error}</span>
      <div class="strip-actions">
        <button type="button" class="strip-btn" on:click={() => error.set(null)}>关闭</button>
        <button type="button" class="strip-btn strip-btn-strong" on:click={() => void leaveRoomAndNavigateHome()}>
          返回首页
        </button>
      </div>
    </div>
  {/if}

  {#if autoplayBlocked}
    <div class="status-strip strip-info" role="alert">
      <span>浏览器限制了自动播放通话音频</span>
      <button type="button" class="strip-btn strip-btn-strong" on:click={() => void resumeBlockedAudio()}>
        点击开启声音
      </button>
    </div>
  {/if}

  <!-- Optional developer diagnostics drawer (collapsed by default) -->
  {#if showDiagnostics}
    <div class="diagnostics-drawer">
      <ValidationConsole />
    </div>
  {/if}

  <!-- Main Collaboration Workspace -->
  <div class="room-content">
    <!-- Left / Main Stage: Participant Grid + Floating Media Control Dock -->
    <section
      class="stage-area"
      class:mobile-hidden={mobileActiveView !== 'stage'}
      data-testid="room-tools"
      aria-label="音视频舞台"
    >
      <div class="video-stage {stageGridClass}" class:has-spotlight={Boolean(spotlightId)}>
        <!-- Local Participant Tile -->
        <div
          id="tile-local"
          class="participant-tile"
          class:spotlight={spotlightId === 'local'}
          data-testid="local-video-tile"
        >
          {#if $localPreviewStream && (!$localVideoState.muted || $screenShareState.active)}
            <video
              class="tile-video"
              class:mirrored={!$screenShareState.active}
              class:contain={$screenShareState.active}
              autoplay
              muted
              playsinline
              use:attachStream={$localPreviewStream}
            ></video>
          {:else}
            <div class="avatar-placeholder">
              <div class="avatar-circle self">{avatarInitial($currentUserName || '我')}</div>
              <span class="avatar-hint">
                {$localVideoState.active && $localVideoState.muted
                  ? '已暂停画面'
                  : '摄像头未开启'}
              </span>
            </div>
          {/if}

          <div class="tile-overlay-top">
            {#if $screenShareState.active}
              <span class="tile-pill pill-live">正在共享屏幕</span>
            {/if}
            <button
              type="button"
              class="tile-icon-btn"
              aria-label={spotlightId === 'local' ? '取消放大' : '放大画面'}
              on:click={() => (spotlightId = spotlightId === 'local' ? null : 'local')}
            >
              {spotlightId === 'local' ? '⤢' : '⤢'}
            </button>
            <button
              type="button"
              class="tile-icon-btn"
              aria-label="全屏查看"
              on:click={() => toggleFullscreenTile('tile-local')}
            >
              ⛶
            </button>
          </div>

          <div class="tile-overlay-bottom">
            <span class="tile-name" title={$currentUserName || '我'}>
              {$currentUserName || '我'} (我)
            </span>
            <div class="tile-badges">
              <span class="badge-dot" class:on={$localAudioState.active && !$localAudioState.muted}>
                {$localAudioState.active ? ($localAudioState.muted ? '已静音' : '语音中') : '麦关'}
              </span>
            </div>
          </div>
        </div>

        <!-- Remote Participant Tiles -->
        {#each $participants as participant (participant.id)}
          {@const remoteStream = $remoteVideoStreams.get(participant.id) ?? null}
          {@const showVideo = isRemoteVideoVisible(participant.id)}
          {@const remoteState = remoteMediaStates.get(participant.id)}
          {@const peerConn = $peerStates.get(participant.id)}
          {@const peerStat = $peerStatsMap.get(participant.id)}
          <div
            id={`tile-${participant.id}`}
            class="participant-tile"
            class:spotlight={spotlightId === participant.id}
            data-testid={`remote-video-${participant.id}`}
          >
            {#if showVideo && remoteStream}
              <video
                class="tile-video contain"
                autoplay
                playsinline
                use:attachStream={remoteStream}
              >
                <track kind="captions" />
              </video>
            {:else}
              <div class="avatar-placeholder">
                <div class="avatar-circle">{avatarInitial(participant.name)}</div>
                <span class="avatar-hint">
                  {peerConn?.connectionState === 'connected'
                    ? '未开启画面'
                    : '正在建立 P2P 连接…'}
                </span>
              </div>
            {/if}

            <div class="tile-overlay-top">
              {#if remoteState?.screenSharing}
                <span class="tile-pill pill-live">屏幕共享</span>
              {/if}
              {#if peerStat?.rttMs !== null && peerStat?.rttMs !== undefined}
                <span class="tile-pill">{Math.round(peerStat.rttMs)} ms</span>
              {/if}
              <button
                type="button"
                class="tile-icon-btn"
                aria-label="放大画面"
                on:click={() =>
                  (spotlightId = spotlightId === participant.id ? null : participant.id)}
              >
                ⤢
              </button>
              <button
                type="button"
                class="tile-icon-btn"
                aria-label="全屏查看"
                on:click={() => toggleFullscreenTile(`tile-${participant.id}`)}
              >
                ⛶
              </button>
            </div>

            <div class="tile-overlay-bottom">
              <span class="tile-name" title={participant.name}>{participant.name}</span>
              <div class="tile-badges">
                {#if remoteState?.audioActive}
                  <span class="badge-dot" class:on={!remoteState.audioMuted}>
                    {remoteState.audioMuted ? '已静音' : '语音中'}
                  </span>
                {:else if $remoteAudioStreams.has(participant.id)}
                  <span class="badge-dot on">音频</span>
                {/if}
              </div>
            </div>
          </div>
        {/each}
      </div>

      <!-- Hidden remote audio elements for active peer audio tracks -->
      <div class="sr-audio-sink" aria-hidden="true">
        {#each Array.from($remoteAudioStreams.entries()) as [peerId, stream] (peerId)}
          <audio autoplay playsinline use:attachStream={stream}></audio>
        {/each}
      </div>

      <!-- Floating Bottom Media Control Dock -->
      <div class="control-dock" role="toolbar" aria-label="媒体控制栏">
        <!-- Microphone group -->
        <div class="control-group">
          <button
            type="button"
            class="dock-btn"
            class:dock-active={$localAudioState.active && !$localAudioState.muted}
            class:dock-muted={$localAudioState.active && $localAudioState.muted}
            disabled={audioPending}
            on:click={() => void handleToggleVoice()}
          >
            {audioPending ? '处理中…' : $localAudioState.active ? '关闭麦克风' : '开启麦克风'}
          </button>
          {#if $localAudioState.active}
            <button
              type="button"
              class="dock-sub-btn"
              on:click={handleToggleMute}
            >
              {$localAudioState.muted ? '取消静音' : '静音'}
            </button>
          {/if}
          {#if audioDevices.length > 0}
            <div class="device-menu-anchor">
              <button
                type="button"
                class="dock-caret-btn"
                aria-label="选择麦克风设备"
                aria-expanded={showAudioMenu}
                on:click|stopPropagation={() => {
                  showAudioMenu = !showAudioMenu;
                  showVideoMenu = false;
                }}
              >
                ▴
              </button>
              {#if showAudioMenu}
                <div class="device-popover" role="menu">
                  <div class="popover-title">选择麦克风</div>
                  {#each audioDevices as dev (dev.deviceId)}
                    <button
                      type="button"
                      class="popover-item"
                      class:selected={selectedAudioDeviceId === dev.deviceId}
                      on:click={() => void handleSwitchAudioDevice(dev.deviceId)}
                    >
                      {dev.label || `麦克风 ${dev.deviceId.slice(0, 6)}`}
                    </button>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
        </div>

        <!-- Camera group -->
        <div class="control-group">
          <button
            type="button"
            class="dock-btn"
            class:dock-active={$localVideoState.active && !$localVideoState.muted}
            class:dock-muted={$localVideoState.active && $localVideoState.muted}
            data-testid="video-toggle"
            disabled={videoPending}
            on:click={() => void handleToggleVideo()}
          >
            {videoPending ? '处理中…' : $localVideoState.active ? '关闭摄像头' : '开启摄像头'}
          </button>
          {#if $localVideoState.active}
            <button
              type="button"
              class="dock-sub-btn"
              on:click={handleToggleVideoMute}
            >
              {$localVideoState.muted ? '恢复画面' : '暂停画面'}
            </button>
          {/if}
          {#if videoDevices.length > 0}
            <div class="device-menu-anchor">
              <button
                type="button"
                class="dock-caret-btn"
                aria-label="选择摄像头设备"
                aria-expanded={showVideoMenu}
                on:click|stopPropagation={() => {
                  showVideoMenu = !showVideoMenu;
                  showAudioMenu = false;
                }}
              >
                ▴
              </button>
              {#if showVideoMenu}
                <div class="device-popover" role="menu">
                  <div class="popover-title">选择摄像头</div>
                  {#each videoDevices as dev (dev.deviceId)}
                    <button
                      type="button"
                      class="popover-item"
                      class:selected={selectedVideoDeviceId === dev.deviceId}
                      on:click={() => void handleSwitchVideoDevice(dev.deviceId)}
                    >
                      {dev.label || `摄像头 ${dev.deviceId.slice(0, 6)}`}
                    </button>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
        </div>

        <!-- Screen share -->
        <button
          type="button"
          class="dock-btn"
          class:dock-share={$screenShareState.active}
          disabled={screenPending}
          on:click={() => void handleToggleScreenShare()}
        >
          {screenPending ? '准备中…' : $screenShareState.active ? '停止共享' : '共享屏幕'}
        </button>
      </div>
    </section>

    <!-- Right Collaboration Sidebar: Members Strip + Files + Chat -->
    <aside
      class="collab-sidebar"
      class:mobile-hidden={mobileActiveView !== 'collab'}
      class:drag-over={isDraggingFile}
      aria-label="协作边栏"
      on:dragover|preventDefault={() => (isDraggingFile = true)}
      on:dragleave={() => (isDraggingFile = false)}
      on:drop={handleDropFile}
    >
      <!-- Compact Always-Visible Online Members Bar -->
      <div class="members-bar" data-testid="participants-panel">
        <div class="members-header">
          <span class="members-title">在线成员 ({totalTiles})</span>
          <button
            type="button"
            class="link-btn"
            on:click={() => (showMembersExpanded = !showMembersExpanded)}
          >
            {showMembersExpanded ? '收起' : '详情'}
          </button>
        </div>
        <div class="members-chips" class:expanded={showMembersExpanded}>
          <span class="member-chip self" title={$currentUserName || '我'}>
            <span class="chip-dot on"></span>
            <span class="chip-name">{$currentUserName || '我'} (我)</span>
            {#if isHost}<span class="host-tag">房主</span>{/if}
          </span>
          {#each $participants as participant (participant.id)}
            {@const pState = $peerStates.get(participant.id)}
            <span class="member-chip" title={participant.name}>
              <span
                class="chip-dot"
                class:on={pState?.connectionState === 'connected'}
              ></span>
              <span class="chip-name">{participant.name}</span>
              {#if roomHostId === participant.id}<span class="host-tag">房主</span>{/if}
            </span>
          {/each}
        </div>
      </div>

      <!-- Pending Incoming File Confirmation Banner (for large or manual-confirm files) -->
      {#if $pendingIncomingFiles.length > 0}
        <div class="incoming-file-alerts">
          {#each $pendingIncomingFiles as offer (offer.key)}
            <div class="incoming-card" role="alert">
              <div class="incoming-info">
                <strong title={offer.info.name}>{offer.peerName} 请求发送文件</strong>
                <span class="incoming-meta" title={offer.info.name}>
                  {offer.info.name} ({formatBytes(offer.info.size)})
                </span>
              </div>
              <div class="incoming-actions">
                <button type="button" class="btn-xs btn-primary" on:click={offer.accept}>
                  接收
                </button>
                <button type="button" class="btn-xs btn-secondary" on:click={offer.reject}>
                  拒收
                </button>
              </div>
            </div>
          {/each}
        </div>
      {/if}

      <!-- File Transfer Tray (shows active/recent transfers + compact picker/dropzone) -->
      <div class="file-tray">
        <div class="file-tray-head">
          <span class="tray-title">文件直传（上限 100 MB）</span>
          <div class="file-tray-controls">
            <label class="auto-accept-toggle" title="关闭后每次接收文件均需手动确认">
              <input type="checkbox" bind:checked={$autoAcceptSmallFiles} />
              <span>自动收 &le;10MB</span>
            </label>
            {#if $fileTransfers.some((t) => t.status !== 'in-progress')}
              <button type="button" class="link-btn" on:click={clearCompletedTransfers}>
                清空记录
              </button>
            {/if}
          </div>
        </div>

        <div class="file-picker-row">
          <input
            bind:this={fileInputElement}
            type="file"
            data-testid="file-input"
            class="file-input-native"
            id="room-file-input"
            on:change={handleFileChange}
          />
          <label for="room-file-input" class="file-choose-btn">
            {selectedFile ? '更换文件' : '选择 / 拖拽文件'}
          </label>
          {#if $participants.length > 1}
            <select
              bind:value={selectedPeerId}
              class="peer-select"
              aria-label="选择接收成员"
            >
              <option value="">发给全员</option>
              {#each $participants as participant (participant.id)}
                <option value={participant.id}>{participant.name}</option>
              {/each}
            </select>
          {/if}
          <button
            type="button"
            class="send-file-btn"
            data-testid="send-file"
            disabled={!selectedFile || isSendingFile}
            on:click={() => void handleSendFile()}
          >
            {isSendingFile ? '传输中…' : '发送文件'}
          </button>
        </div>

        {#if selectedFile}
          <div class="selected-file-pill">
            <span class="selected-file-name" title={selectedFile.name}>{selectedFile.name}</span>
            <span class="selected-file-size">{formatBytes(selectedFile.size)}</span>
          </div>
        {/if}

        <div class="transfer-list" data-testid="transfer-list">
          {#each $fileTransfers as transfer (transfer.key)}
            <div class="transfer-item">
              <div class="transfer-top">
                <span class="transfer-name" title={transfer.name}>
                  {transfer.direction === 'send' ? '↑' : '↓'} {transfer.name}
                </span>
                <span class="transfer-status status-{transfer.status}">
                  {transferStatusLabel(transfer.status)}
                </span>
              </div>
              <div class="transfer-bar-track">
                <div
                  class="transfer-bar-fill status-{transfer.status}"
                  style="width: {Math.min(100, Math.round(transfer.progress))}%"
                ></div>
              </div>
              <div class="transfer-bottom">
                <span class="transfer-meta">
                  {transfer.peerName} · {formatBytes(transfer.bytesTransferred)} / {formatBytes(transfer.size)} · {Math.round(transfer.progress)}%
                  {#if transfer.status === 'in-progress' && transfer.speedBps}
                    · {formatSpeed(transfer.speedBps)}
                  {/if}
                </span>
                <div class="transfer-actions">
                  {#if transfer.status === 'in-progress'}
                    <button
                      type="button"
                      class="btn-xs btn-danger-outline"
                      on:click={() => handleCancelTransfer(transfer)}
                    >
                      取消
                    </button>
                  {:else if transfer.direction === 'receive' && transfer.status === 'completed' && transfer.blob}
                    <button
                      type="button"
                      class="btn-xs btn-primary"
                      on:click={() => downloadFile(transfer)}
                    >
                      下载
                    </button>
                  {/if}
                </div>
              </div>
              {#if transfer.error}
                <div class="transfer-error">{transfer.error}</div>
              {/if}
            </div>
          {/each}
        </div>
      </div>

      <!-- Chat Messages Stream -->
      <div class="chat-panel">
        <div
          class="message-list"
          data-testid="message-list"
          bind:this={messageListElement}
          on:scroll={handleMessageScroll}
        >
          {#if messages.length === 0}
            <div class="empty-chat">
              <p>开始 P2P 端到端加密聊天，或直接将文件拖入此区域发送</p>
            </div>
          {/if}

          {#each messages as msg (msg.id)}
            {#if msg.type === 'system'}
              <div class="msg-system">
                <span>{msg.content}</span>
              </div>
            {:else}
              <div class="msg-row" class:own={msg.senderId === $currentUserId}>
                <div class="msg-header">
                  <span class="msg-sender" title={msg.senderName}>{msg.senderName}</span>
                  <span class="msg-time">{formatTimestamp(msg.timestamp)}</span>
                </div>
                <div class="msg-bubble">
                  {#each splitMessageLinks(msg.content) as seg}
                    {#if seg.type === 'link'}
                      <a href={seg.value} target="_blank" rel="noopener noreferrer">{seg.value}</a>
                    {:else}
                      {seg.value}
                    {/if}
                  {/each}
                </div>
              </div>
            {/if}
          {/each}
        </div>

        {#if unreadCount > 0}
          <button
            type="button"
            class="new-msg-pill"
            on:click={() => void scrollToBottom(true)}
          >
            ↓ {unreadCount} 条新消息
          </button>
        {/if}

        <!-- Composer -->
        <div class="message-input-container">
          {#if openDataChannelPeers.length === 0}
            <div class="composer-hint">
              当前暂无已连通的远端成员，消息会暂存并在新成员加入后自动同步
            </div>
          {/if}
          <div class="composer-row">
            <textarea
              bind:this={textareaElement}
              bind:value={messageInput}
              rows="1"
              placeholder="输入消息（Enter 发送，Shift+Enter 换行）"
              data-testid="message-input"
              aria-label="聊天消息输入框"
              class="message-textarea"
              on:input={autoResizeTextarea}
              on:keydown={handleComposerKeydown}
            ></textarea>
            <button
              type="button"
              class="send-btn"
              data-testid="send-message"
              disabled={!isValidMessage(messageInput)}
              on:click={handleSendMessage}
            >
              发送
            </button>
          </div>
        </div>
      </div>
    </aside>
  </div>

  <!-- Mobile Bottom Navigation Switcher (< 960px) -->
  <nav class="mobile-nav" aria-label="视图切换">
    <button
      type="button"
      class:active={mobileActiveView === 'stage'}
      on:click={() => (mobileActiveView = 'stage')}
    >
      音视频舞台 ({totalTiles})
    </button>
    <button
      type="button"
      class:active={mobileActiveView === 'collab'}
      on:click={() => {
        mobileActiveView = 'collab';
        unreadCount = 0;
      }}
    >
      聊天与文件{#if unreadCount > 0} ({unreadCount}){/if}
    </button>
  </nav>
</div>

<style>
  .room {
    display: flex;
    flex-direction: column;
    height: 100vh;
    height: 100dvh;
    width: 100%;
    overflow: hidden;
    background: var(--bg-stage);
    color: var(--text-on-dark);
  }

  /* Header */
  .room-header {
    flex: 0 0 auto;
    min-height: 56px;
    padding: 8px 16px;
    background: rgba(15, 23, 42, 0.96);
    border-bottom: 1px solid var(--border-dark);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    z-index: 30;
  }

  .header-left {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1 1 auto;
  }

  .brand-dot {
    width: 30px;
    height: 30px;
    border-radius: 9px;
    background: linear-gradient(135deg, #2563eb 0%, #0ea5e9 100%);
    color: #fff;
    font-weight: 800;
    font-size: 0.9rem;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .room-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }

  .room-title {
    font-size: 0.92rem;
    font-weight: 600;
    color: var(--text-on-dark);
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .room-count-pill {
    padding: 2px 8px;
    border-radius: var(--radius-pill);
    background: rgba(51, 65, 85, 0.8);
    color: #cbd5e1;
    font-size: 0.74rem;
    font-weight: 600;
    white-space: nowrap;
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .header-btn {
    padding: 6px 12px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-dark);
    background: rgba(30, 41, 59, 0.9);
    color: var(--text-on-dark);
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.16s ease, border-color 0.16s ease;
  }

  .header-btn:hover {
    background: rgba(51, 65, 85, 0.95);
    border-color: rgba(148, 163, 184, 0.45);
  }

  .header-btn.active-toggle {
    background: var(--brand-primary);
    border-color: var(--brand-primary);
    color: #fff;
  }

  .leave-btn {
    padding: 6px 14px;
    border-radius: var(--radius-sm);
    border: none;
    background: var(--danger);
    color: #fff;
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }

  .leave-btn:hover {
    background: var(--danger-hover);
  }

  /* Status strips */
  .status-strip {
    flex: 0 0 auto;
    padding: 8px 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    font-size: 0.84rem;
    font-weight: 500;
  }

  .strip-warn {
    background: rgba(217, 119, 6, 0.22);
    color: #fde68a;
    border-bottom: 1px solid rgba(245, 158, 11, 0.35);
  }

  .strip-error {
    background: rgba(220, 38, 38, 0.24);
    color: #fecaca;
    border-bottom: 1px solid rgba(239, 68, 68, 0.4);
  }

  .strip-info {
    background: rgba(37, 99, 235, 0.24);
    color: #bfdbfe;
    border-bottom: 1px solid rgba(59, 130, 246, 0.4);
  }

  .strip-actions {
    display: flex;
    gap: 8px;
  }

  .strip-btn {
    padding: 4px 10px;
    border-radius: 6px;
    border: 1px solid rgba(255, 255, 255, 0.3);
    background: transparent;
    color: #fff;
    font-size: 0.78rem;
    cursor: pointer;
  }

  .strip-btn-strong {
    background: rgba(255, 255, 255, 0.18);
    font-weight: 600;
  }

  /* Collapsible Diagnostics Drawer */
  .diagnostics-drawer {
    flex: 0 0 auto;
    max-height: 40vh;
    overflow-y: auto;
    padding: 12px 16px;
    background: #f1f5f9;
    color: var(--text-primary);
    border-bottom: 1px solid var(--border-subtle);
  }

  /* Main Split Workspace */
  .room-content {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    overflow: hidden;
  }

  /* Stage Area (Left) */
  .stage-area {
    flex: 1 1 0;
    min-width: 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    padding: 14px 16px;
    gap: 12px;
    overflow: hidden;
  }

  .video-stage {
    flex: 1 1 0;
    min-height: 0;
    display: grid;
    gap: 12px;
    align-content: stretch;
  }

  .video-stage.grid-1 {
    grid-template-columns: minmax(0, 1fr);
    max-width: 920px;
    width: 100%;
    margin: 0 auto;
  }

  .video-stage.grid-2 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .video-stage.grid-4 {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-auto-rows: minmax(0, 1fr);
  }

  .video-stage.grid-many {
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
    grid-auto-rows: minmax(180px, 1fr);
    overflow-y: auto;
  }

  .video-stage.has-spotlight {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .participant-tile {
    position: relative;
    background: var(--bg-stage-card);
    border: 1px solid var(--border-dark);
    border-radius: var(--radius-lg);
    overflow: hidden;
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 0;
  }

  .participant-tile.spotlight {
    grid-column: span 2;
    grid-row: span 2;
    border-color: var(--brand-primary);
  }

  .tile-video {
    width: 100%;
    height: 100%;
    object-fit: cover;
    background: #020617;
  }

  .tile-video.mirrored {
    transform: scaleX(-1);
  }

  .tile-video.contain {
    object-fit: contain;
  }

  .avatar-placeholder {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 10px;
    padding: 16px;
    text-align: center;
  }

  .avatar-circle {
    width: 68px;
    height: 68px;
    border-radius: 50%;
    background: linear-gradient(135deg, #334155 0%, #475569 100%);
    color: #fff;
    font-size: 1.6rem;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 2px solid rgba(148, 163, 184, 0.35);
  }

  .avatar-circle.self {
    background: linear-gradient(135deg, #2563eb 0%, #0ea5e9 100%);
  }

  .avatar-hint {
    font-size: 0.8rem;
    color: var(--text-on-dark-muted);
  }

  .tile-overlay-top {
    position: absolute;
    top: 10px;
    right: 10px;
    display: flex;
    align-items: center;
    gap: 6px;
    z-index: 2;
  }

  .tile-pill {
    padding: 3px 8px;
    border-radius: var(--radius-pill);
    background: rgba(15, 23, 42, 0.72);
    color: #e2e8f0;
    font-size: 0.72rem;
    font-weight: 600;
    backdrop-filter: blur(6px);
  }

  .tile-pill.pill-live {
    background: rgba(37, 99, 235, 0.88);
    color: #fff;
  }

  .tile-icon-btn {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: rgba(15, 23, 42, 0.68);
    color: #f8fafc;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 0.82rem;
  }

  .tile-icon-btn:hover {
    background: rgba(37, 99, 235, 0.85);
  }

  .tile-overlay-bottom {
    position: absolute;
    left: 10px;
    right: 10px;
    bottom: 10px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    pointer-events: none;
  }

  .tile-name {
    padding: 4px 10px;
    border-radius: var(--radius-sm);
    background: rgba(15, 23, 42, 0.72);
    color: #fff;
    font-size: 0.82rem;
    font-weight: 600;
    max-width: 65%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    backdrop-filter: blur(6px);
  }

  .tile-badges {
    display: flex;
    gap: 6px;
  }

  .badge-dot {
    padding: 3px 8px;
    border-radius: var(--radius-pill);
    background: rgba(15, 23, 42, 0.75);
    color: #cbd5e1;
    font-size: 0.72rem;
    font-weight: 600;
  }

  .badge-dot.on {
    background: rgba(22, 163, 74, 0.86);
    color: #fff;
  }

  .sr-audio-sink {
    position: absolute;
    width: 0;
    height: 0;
    overflow: hidden;
    pointer-events: none;
  }

  /* Bottom Media Control Dock */
  .control-dock {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: 10px;
    padding: 10px 14px;
    background: rgba(15, 23, 42, 0.92);
    border: 1px solid var(--border-dark);
    border-radius: var(--radius-lg);
  }

  .control-group {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    position: relative;
  }

  .dock-btn {
    padding: 9px 15px;
    border-radius: var(--radius-sm);
    border: 1px solid rgba(148, 163, 184, 0.28);
    background: #1e293b;
    color: #f8fafc;
    font-size: 0.86rem;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.16s ease, border-color 0.16s ease;
  }

  .dock-btn:hover:not(:disabled) {
    background: #334155;
  }

  .dock-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .dock-btn.dock-active {
    background: #16a34a;
    border-color: #16a34a;
    color: #fff;
  }

  .dock-btn.dock-muted {
    background: #b45309;
    border-color: #d97706;
    color: #fff;
  }

  .dock-btn.dock-share {
    background: var(--brand-primary);
    border-color: var(--brand-primary);
    color: #fff;
  }

  .dock-sub-btn {
    padding: 9px 10px;
    border-radius: var(--radius-sm);
    border: 1px solid rgba(148, 163, 184, 0.24);
    background: rgba(30, 41, 59, 0.8);
    color: #e2e8f0;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
  }

  .dock-sub-btn:hover {
    background: #334155;
  }

  .device-menu-anchor {
    position: relative;
  }

  .dock-caret-btn {
    width: 30px;
    height: 36px;
    border-radius: var(--radius-sm);
    border: 1px solid rgba(148, 163, 184, 0.24);
    background: rgba(30, 41, 59, 0.8);
    color: #cbd5e1;
    cursor: pointer;
    font-size: 0.78rem;
  }

  .dock-caret-btn:hover {
    background: #334155;
    color: #fff;
  }

  .device-popover {
    position: absolute;
    bottom: calc(100% + 8px);
    left: 0;
    min-width: 220px;
    max-width: 280px;
    background: var(--bg-surface);
    color: var(--text-primary);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-lg);
    padding: 6px;
    z-index: 40;
  }

  .popover-title {
    font-size: 0.74rem;
    font-weight: 700;
    color: var(--text-muted);
    padding: 4px 8px 6px;
  }

  .popover-item {
    width: 100%;
    text-align: left;
    border: none;
    background: transparent;
    color: var(--text-primary);
    padding: 7px 8px;
    border-radius: 6px;
    font-size: 0.82rem;
    cursor: pointer;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .popover-item:hover {
    background: var(--bg-surface-muted);
  }

  .popover-item.selected {
    background: var(--brand-soft);
    color: var(--brand-primary);
    font-weight: 600;
  }

  /* Right Collaboration Sidebar */
  .collab-sidebar {
    flex: 0 0 380px;
    width: 380px;
    max-width: 42vw;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--bg-surface);
    color: var(--text-primary);
    border-left: 1px solid var(--border-subtle);
    overflow: hidden;
    position: relative;
  }

  .collab-sidebar.drag-over::after {
    content: '松开鼠标即可发送文件';
    position: absolute;
    inset: 8px;
    background: rgba(37, 99, 235, 0.9);
    color: #fff;
    border: 2px dashed #fff;
    border-radius: var(--radius-md);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 1.05rem;
    font-weight: 700;
    z-index: 50;
    pointer-events: none;
  }

  /* Members bar */
  .members-bar {
    flex: 0 0 auto;
    padding: 10px 14px;
    background: var(--bg-surface-muted);
    border-bottom: 1px solid var(--border-subtle);
  }

  .members-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 6px;
  }

  .members-title {
    font-size: 0.8rem;
    font-weight: 700;
    color: var(--text-secondary);
  }

  .link-btn {
    background: transparent;
    border: none;
    color: var(--brand-primary);
    font-size: 0.78rem;
    font-weight: 600;
    cursor: pointer;
  }

  .members-chips {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding-bottom: 2px;
  }

  .members-chips.expanded {
    flex-wrap: wrap;
    max-height: 120px;
    overflow-y: auto;
  }

  .member-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: var(--radius-pill);
    background: var(--bg-surface);
    border: 1px solid var(--border-subtle);
    font-size: 0.78rem;
    max-width: 160px;
    flex-shrink: 0;
  }

  .member-chip.self {
    border-color: #bfdbfe;
    background: var(--brand-soft);
  }

  .chip-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: #94a3b8;
    flex-shrink: 0;
  }

  .chip-dot.on {
    background: #16a34a;
  }

  .chip-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .host-tag {
    padding: 1px 5px;
    border-radius: 4px;
    background: #dbeafe;
    color: #1d4ed8;
    font-size: 0.68rem;
    font-weight: 700;
    flex-shrink: 0;
  }

  /* Incoming File Confirmation Cards */
  .incoming-file-alerts {
    flex: 0 0 auto;
    padding: 8px 12px;
    background: #eff6ff;
    border-bottom: 1px solid #bfdbfe;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .incoming-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 10px;
    background: #fff;
    border: 1px solid #bfdbfe;
    border-radius: var(--radius-sm);
  }

  .incoming-info {
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 0.78rem;
  }

  .incoming-meta {
    color: var(--text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .incoming-actions {
    display: flex;
    gap: 6px;
    flex-shrink: 0;
  }

  /* File Transfer Tray */
  .file-tray {
    flex: 0 0 auto;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border-subtle);
    background: #fff;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .file-tray-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .tray-title {
    font-size: 0.8rem;
    font-weight: 700;
    color: var(--text-secondary);
  }

  .file-tray-controls {
    display: flex;
    align-items: center;
    gap: 10px;
  }

  .auto-accept-toggle {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 0.74rem;
    color: var(--text-muted);
    cursor: pointer;
  }

  .file-picker-row {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }

  .file-input-native {
    position: absolute;
    width: 1px;
    height: 1px;
    opacity: 0;
    pointer-events: none;
  }

  .file-choose-btn {
    flex: 1 1 auto;
    min-width: 0;
    padding: 7px 10px;
    border-radius: var(--radius-sm);
    border: 1px dashed #94a3b8;
    background: var(--bg-surface-muted);
    color: var(--text-primary);
    font-size: 0.8rem;
    font-weight: 600;
    text-align: center;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .file-choose-btn:hover {
    border-color: var(--brand-primary);
    color: var(--brand-primary);
  }

  .peer-select {
    min-width: 0;
    max-width: 120px;
    padding: 7px 8px;
    border-radius: var(--radius-sm);
    border: 1px solid #cbd5e1;
    background: #fff;
    font-size: 0.78rem;
  }

  .send-file-btn {
    padding: 7px 12px;
    border-radius: var(--radius-sm);
    border: none;
    background: var(--brand-primary);
    color: #fff;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }

  .send-file-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  .selected-file-pill {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 9px;
    border-radius: 6px;
    background: var(--brand-soft);
    font-size: 0.78rem;
  }

  .selected-file-name {
    color: var(--brand-primary);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .selected-file-size {
    color: var(--text-muted);
    flex-shrink: 0;
  }

  .transfer-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-height: 150px;
    overflow-y: auto;
  }

  .transfer-item {
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--bg-surface-muted);
    border: 1px solid var(--border-subtle);
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .transfer-top,
  .transfer-bottom {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .transfer-name {
    font-size: 0.8rem;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .transfer-status {
    font-size: 0.7rem;
    font-weight: 700;
    padding: 1px 6px;
    border-radius: var(--radius-pill);
    flex-shrink: 0;
  }

  .transfer-status.status-in-progress {
    background: #dbeafe;
    color: #1d4ed8;
  }

  .transfer-status.status-completed {
    background: #dcfce7;
    color: #15803d;
  }

  .transfer-status.status-cancelled {
    background: #f1f5f9;
    color: #475569;
  }

  .transfer-status.status-failed {
    background: #fee2e2;
    color: #b91c1c;
  }

  .transfer-bar-track {
    width: 100%;
    height: 4px;
    border-radius: 999px;
    background: #e2e8f0;
    overflow: hidden;
  }

  .transfer-bar-fill {
    height: 100%;
    background: var(--brand-primary);
    transition: width 0.15s ease;
  }

  .transfer-bar-fill.status-completed {
    background: var(--success);
  }

  .transfer-bar-fill.status-failed {
    background: var(--danger);
  }

  .transfer-meta {
    font-size: 0.72rem;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .transfer-error {
    font-size: 0.72rem;
    color: var(--danger);
  }

  /* Chat Panel */
  .chat-panel {
    flex: 1 1 0;
    min-height: 0;
    display: flex;
    flex-direction: column;
    position: relative;
    overflow: hidden;
  }

  .message-list {
    flex: 1 1 0;
    min-height: 120px;
    overflow-y: auto;
    padding: 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    background: #f8fafc;
  }

  .empty-chat {
    margin: auto;
    text-align: center;
    padding: 20px;
    color: var(--text-muted);
    font-size: 0.84rem;
    line-height: 1.5;
  }

  .msg-system {
    text-align: center;
    margin: 2px 0;
  }

  .msg-system span {
    display: inline-block;
    padding: 3px 10px;
    border-radius: var(--radius-pill);
    background: #e2e8f0;
    color: var(--text-secondary);
    font-size: 0.74rem;
  }

  .msg-row {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    max-width: 88%;
  }

  .msg-row.own {
    align-self: flex-end;
    align-items: flex-end;
  }

  .msg-header {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 3px;
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .msg-sender {
    font-weight: 600;
    max-width: 140px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .msg-bubble {
    padding: 8px 12px;
    border-radius: 12px;
    background: #fff;
    border: 1px solid var(--border-subtle);
    color: var(--text-primary);
    font-size: 0.88rem;
    line-height: 1.48;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .msg-row.own .msg-bubble {
    background: var(--brand-primary);
    border-color: var(--brand-primary);
    color: #fff;
  }

  .msg-bubble a {
    color: inherit;
    text-decoration: underline;
  }

  .new-msg-pill {
    position: absolute;
    bottom: 84px;
    left: 50%;
    transform: translateX(-50%);
    padding: 5px 12px;
    border-radius: var(--radius-pill);
    border: none;
    background: var(--brand-primary);
    color: #fff;
    font-size: 0.76rem;
    font-weight: 600;
    cursor: pointer;
    box-shadow: var(--shadow-md);
  }

  .message-input-container {
    flex: 0 0 auto;
    position: sticky;
    bottom: 0;
    padding: 10px 12px;
    background: #fff;
    border-top: 1px solid var(--border-subtle);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .composer-hint {
    font-size: 0.72rem;
    color: var(--text-muted);
  }

  .composer-row {
    display: flex;
    align-items: flex-end;
    gap: 8px;
  }

  .message-textarea {
    flex: 1 1 0;
    min-width: 0;
    resize: none;
    padding: 8px 11px;
    border-radius: var(--radius-sm);
    border: 1px solid #cbd5e1;
    font-size: 0.88rem;
    line-height: 1.45;
    max-height: 120px;
    overflow-y: auto;
  }

  .message-textarea:focus {
    outline: none;
    border-color: var(--brand-primary);
    box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.12);
  }

  .send-btn {
    flex: 0 0 auto;
    padding: 9px 16px;
    border-radius: var(--radius-sm);
    border: none;
    background: var(--brand-primary);
    color: #fff;
    font-size: 0.86rem;
    font-weight: 600;
    cursor: pointer;
  }

  .send-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  /* Buttons & Modals */
  .btn-xs {
    padding: 3px 9px;
    border-radius: 6px;
    font-size: 0.74rem;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid transparent;
  }

  .btn-primary {
    padding: 9px 16px;
    border-radius: var(--radius-sm);
    border: none;
    background: var(--brand-primary);
    color: #fff;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-primary:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .btn-secondary {
    padding: 9px 16px;
    border-radius: var(--radius-sm);
    border: 1px solid #cbd5e1;
    background: #fff;
    color: var(--text-primary);
    font-weight: 600;
    cursor: pointer;
  }

  .btn-danger {
    padding: 9px 16px;
    border-radius: var(--radius-sm);
    border: none;
    background: var(--danger);
    color: #fff;
    font-weight: 600;
    cursor: pointer;
  }

  .btn-danger-outline {
    background: transparent;
    border-color: #fca5a5;
    color: var(--danger);
  }

  .modal-overlay {
    position: fixed;
    inset: 0;
    background: rgba(2, 6, 23, 0.72);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    z-index: 1000;
  }

  .modal {
    width: 100%;
    max-width: 420px;
    background: var(--bg-surface);
    color: var(--text-primary);
    border-radius: var(--radius-lg);
    padding: 24px;
    box-shadow: var(--shadow-lg);
  }

  .modal h2 {
    font-size: 1.25rem;
    margin-bottom: 6px;
  }

  .modal-subtitle {
    color: var(--text-secondary);
    font-size: 0.86rem;
    margin-bottom: 16px;
    word-break: break-all;
  }

  .modal-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .modal-label {
    font-size: 0.82rem;
    font-weight: 600;
    color: var(--text-primary);
  }

  .modal-input {
    width: 100%;
    padding: 10px 12px;
    border: 1px solid #cbd5e1;
    border-radius: var(--radius-sm);
    font-size: 0.92rem;
  }

  .modal-error {
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: #fef2f2;
    border: 1px solid #fecaca;
    color: #b91c1c;
    font-size: 0.82rem;
  }

  .modal-actions {
    margin-top: 8px;
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    flex-wrap: wrap;
  }

  /* Mobile Switcher */
  .mobile-nav {
    display: none;
  }

  @media (max-width: 960px) {
    .room-content {
      flex-direction: column;
    }

    .stage-area.mobile-hidden,
    .collab-sidebar.mobile-hidden {
      display: none;
    }

    .collab-sidebar {
      flex: 1 1 0;
      width: 100%;
      max-width: 100%;
      border-left: none;
    }

    .video-stage.grid-2 {
      grid-template-columns: minmax(0, 1fr);
    }

    .mobile-nav {
      flex: 0 0 auto;
      display: grid;
      grid-template-columns: 1fr 1fr;
      background: #0f172a;
      border-top: 1px solid var(--border-dark);
      padding-bottom: env(safe-area-inset-bottom, 0);
    }

    .mobile-nav button {
      padding: 12px 8px;
      border: none;
      background: transparent;
      color: var(--text-on-dark-muted);
      font-size: 0.86rem;
      font-weight: 600;
      cursor: pointer;
    }

    .mobile-nav button.active {
      color: #fff;
      background: rgba(37, 99, 235, 0.22);
      border-top: 2px solid var(--brand-primary);
    }
  }

  @media (max-width: 640px) {
    .room-header {
      padding: 8px 10px;
    }

    .room-title {
      max-width: 120px;
    }

    .control-dock {
      padding: 8px 10px;
      gap: 6px;
    }

    .dock-btn {
      padding: 8px 10px;
      font-size: 0.8rem;
    }
  }
</style>
