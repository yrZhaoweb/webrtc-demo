<script lang="ts">
  import { tick } from 'svelte';
  import { navigate } from 'svelte-routing';
  import { avesService } from '../services/avesService';
  import {
    formatFriendlyError,
    generateUserId,
    parseRoomIdFromUrl,
    saveRoomSessionCredentials,
  } from '../utils';

  const { isConnecting, error, createRoom, sdkVersions } = avesService;

  let activeTab: 'create' | 'join' = 'create';
  let userName = '';
  let roomName = '';
  let roomPassword = '';
  let maxCapacityInput = '';
  let showAdvanced = false;

  let joinRoomInput = '';
  let joinUserName = '';
  let joinPassword = '';
  let localError: string | null = null;

  let createNameEl: HTMLInputElement | null = null;
  let joinRoomEl: HTMLInputElement | null = null;

  async function selectTab(tab: 'create' | 'join') {
    activeTab = tab;
    localError = null;
    error.set(null);
    await tick();
    if (tab === 'create') {
      createNameEl?.focus();
    } else {
      joinRoomEl?.focus();
    }
  }

  async function handleCreateRoom() {
    const trimmedName = userName.trim();
    if (!trimmedName || $isConnecting) return;

    localError = null;
    error.set(null);

    const parsedCapacity = maxCapacityInput.trim()
      ? Number.parseInt(maxCapacityInput.trim(), 10)
      : undefined;

    if (
      maxCapacityInput.trim() &&
      (!Number.isInteger(parsedCapacity) || (parsedCapacity ?? 0) < 2 || (parsedCapacity ?? 0) > 100)
    ) {
      localError = '人数上限请输入 2 ~ 100 之间的整数';
      return;
    }

    try {
      const userId = generateUserId();
      const options =
        roomName.trim() || roomPassword || parsedCapacity
          ? {
              ...(roomName.trim() ? { name: roomName.trim() } : {}),
              ...(roomPassword ? { password: roomPassword } : {}),
              ...(parsedCapacity ? { maxCapacity: parsedCapacity } : {}),
            }
          : undefined;

      const roomId = await createRoom(userId, trimmedName, options);

      // Persist creator identity in sessionStorage rather than leaking userId in the URL bar.
      saveRoomSessionCredentials({
        roomId,
        userId,
        userName: trimmedName,
        password: roomPassword || undefined,
        isCreator: true,
      });

      navigate(`/room/${encodeURIComponent(roomId)}`);
    } catch (err) {
      localError = formatFriendlyError(err, '创建房间失败，请检查信令服务器是否已启动');
    }
  }

  function handleJoinRoom() {
    const parsedRoomId = parseRoomIdFromUrl(joinRoomInput);
    const trimmedName = joinUserName.trim();
    localError = null;

    if (!parsedRoomId) {
      localError = '请输入有效的房间号或邀请链接';
      return;
    }

    if (!trimmedName) {
      localError = '请输入您的昵称';
      return;
    }

    const userId = generateUserId();
    saveRoomSessionCredentials({
      roomId: parsedRoomId,
      userId,
      userName: trimmedName,
      password: joinPassword || undefined,
      isCreator: false,
    });

    navigate(`/room/${encodeURIComponent(parsedRoomId)}`);
  }

  function handleCreateKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.isComposing) {
      void handleCreateRoom();
    }
  }

  function handleJoinKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.isComposing) {
      handleJoinRoom();
    }
  }
</script>

<div class="home">
  <div class="home-shell">
    <div class="brand-header">
      <div class="brand-mark" aria-hidden="true">A</div>
      <h1>WebRTC 实时协作室</h1>
      <p class="subtitle">端到端加密音视频通话、屏幕共享、实时文字与大文件直传</p>
      <div class="version-badges" data-testid="sdk-version-badges">
        <span>aves-core {sdkVersions.core}</span>
        <span>aves-node {sdkVersions.node}</span>
      </div>
    </div>

    <div class="lobby-card">
      <div class="mode-tabs" role="tablist" aria-label="房间入口模式">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'create'}
          class="tab-btn"
          class:active={activeTab === 'create'}
          on:click={() => void selectTab('create')}
        >
          创建房间
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'join'}
          class="tab-btn"
          class:active={activeTab === 'join'}
          on:click={() => void selectTab('join')}
        >
          加入房间
        </button>
      </div>

      {#if activeTab === 'create'}
        <form class="lobby-form" on:submit|preventDefault={() => void handleCreateRoom()}>
          <div class="field">
            <label for="create-name">您的昵称</label>
            <input
              id="create-name"
              bind:this={createNameEl}
              bind:value={userName}
              type="text"
              maxlength="40"
              placeholder="请输入您的名字"
              autocomplete="nickname"
              on:keydown={handleCreateKeydown}
            />
          </div>

          <button
            type="button"
            class="advanced-toggle"
            aria-expanded={showAdvanced}
            on:click={() => (showAdvanced = !showAdvanced)}
          >
            <span>{showAdvanced ? '▾ 收起高级房间设置' : '▸ 高级设置（房间名 / 密码 / 人数上限）'}</span>
          </button>

          {#if showAdvanced}
            <div class="advanced-grid">
              <div class="field">
                <label for="room-name">房间名称（可选）</label>
                <input
                  id="room-name"
                  bind:value={roomName}
                  type="text"
                  maxlength="60"
                  placeholder="例如：产品周会"
                />
              </div>
              <div class="field">
                <label for="room-password">房间密码（可选）</label>
                <input
                  id="room-password"
                  bind:value={roomPassword}
                  type="password"
                  maxlength="64"
                  placeholder="留空则为公开房间"
                  autocomplete="new-password"
                />
              </div>
              <div class="field">
                <label for="room-capacity">人数上限（可选）</label>
                <input
                  id="room-capacity"
                  bind:value={maxCapacityInput}
                  type="number"
                  min="2"
                  max="100"
                  placeholder="默认不限制（如 8）"
                />
              </div>
            </div>
          {/if}

          <button
            type="submit"
            class="primary-btn"
            disabled={!userName.trim() || $isConnecting}
          >
            {$isConnecting ? '正在创建房间…' : '确认创建'}
          </button>
        </form>
      {:else}
        <form class="lobby-form" on:submit|preventDefault={handleJoinRoom}>
          <div class="field">
            <label for="join-room-id">房间号或邀请链接</label>
            <input
              id="join-room-id"
              bind:this={joinRoomEl}
              bind:value={joinRoomInput}
              type="text"
              placeholder="粘贴邀请链接或输入 room-xxxx"
              on:keydown={handleJoinKeydown}
            />
          </div>

          <div class="field">
            <label for="join-name">您的昵称</label>
            <input
              id="join-name"
              bind:value={joinUserName}
              type="text"
              maxlength="40"
              placeholder="请输入您的名字"
              autocomplete="nickname"
              on:keydown={handleJoinKeydown}
            />
          </div>

          <div class="field">
            <label for="join-password">房间密码（若房间已加密）</label>
            <input
              id="join-password"
              bind:value={joinPassword}
              type="password"
              maxlength="64"
              placeholder="无密码请留空"
              autocomplete="current-password"
              on:keydown={handleJoinKeydown}
            />
          </div>

          <button
            type="submit"
            class="primary-btn"
            disabled={!joinRoomInput.trim() || !joinUserName.trim() || $isConnecting}
          >
            进入协作室
          </button>
        </form>
      {/if}

      {#if localError || $error}
        <div class="error-banner" role="alert">
          {localError || $error}
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  .home {
    min-height: 100vh;
    min-height: 100dvh;
    width: 100%;
    overflow-y: auto;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px 16px;
    background:
      radial-gradient(circle at 18% 20%, rgba(37, 99, 235, 0.24), transparent 45%),
      radial-gradient(circle at 82% 80%, rgba(14, 165, 233, 0.18), transparent 45%),
      var(--bg-app);
  }

  .home-shell {
    width: 100%;
    max-width: 480px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  .brand-header {
    text-align: center;
    color: var(--text-on-dark);
  }

  .brand-mark {
    width: 48px;
    height: 48px;
    margin: 0 auto 14px;
    border-radius: 14px;
    background: linear-gradient(135deg, #2563eb 0%, #0ea5e9 100%);
    color: #fff;
    font-size: 1.4rem;
    font-weight: 800;
    display: flex;
    align-items: center;
    justify-content: center;
    box-shadow: 0 10px 25px rgba(37, 99, 235, 0.35);
  }

  h1 {
    font-size: 1.85rem;
    font-weight: 700;
    letter-spacing: -0.02em;
    margin-bottom: 8px;
  }

  .subtitle {
    color: var(--text-on-dark-muted);
    font-size: 0.92rem;
    line-height: 1.5;
    margin-bottom: 14px;
  }

  .version-badges {
    display: flex;
    justify-content: center;
    gap: 8px;
    flex-wrap: wrap;
  }

  .version-badges span {
    border: 1px solid var(--border-dark);
    border-radius: var(--radius-pill);
    padding: 4px 10px;
    color: #cbd5e1;
    background: rgba(30, 41, 59, 0.72);
    font-size: 0.75rem;
    font-weight: 600;
  }

  .lobby-card {
    background: var(--bg-surface);
    border-radius: var(--radius-lg);
    padding: 24px;
    box-shadow: var(--shadow-lg);
    border: 1px solid rgba(255, 255, 255, 0.08);
  }

  .mode-tabs {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
    padding: 4px;
    background: var(--bg-surface-muted);
    border-radius: var(--radius-md);
    border: 1px solid var(--border-subtle);
    margin-bottom: 20px;
  }

  .tab-btn {
    border: none;
    background: transparent;
    color: var(--text-secondary);
    padding: 9px 12px;
    border-radius: var(--radius-sm);
    font-size: 0.92rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.16s ease;
  }

  .tab-btn.active {
    background: var(--bg-surface);
    color: var(--brand-primary);
    box-shadow: var(--shadow-sm);
  }

  .lobby-form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    text-align: left;
  }

  .field label {
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text-primary);
  }

  .field input {
    width: 100%;
    padding: 10px 12px;
    font-size: 0.94rem;
    color: var(--text-primary);
    background: var(--bg-surface);
    border: 1px solid #cbd5e1;
    border-radius: var(--radius-sm);
    transition: border-color 0.16s ease, box-shadow 0.16s ease;
  }

  .field input:focus {
    outline: none;
    border-color: var(--brand-primary);
    box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14);
  }

  .advanced-toggle {
    align-self: flex-start;
    background: transparent;
    border: none;
    color: var(--text-secondary);
    font-size: 0.82rem;
    font-weight: 600;
    cursor: pointer;
    padding: 2px 0;
  }

  .advanced-toggle:hover {
    color: var(--brand-primary);
  }

  .advanced-grid {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px;
    background: var(--bg-surface-muted);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
  }

  .primary-btn {
    margin-top: 4px;
    width: 100%;
    padding: 12px 16px;
    border: none;
    border-radius: var(--radius-sm);
    background: var(--brand-primary);
    color: #fff;
    font-size: 0.96rem;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.16s ease, transform 0.12s ease;
  }

  .primary-btn:hover:not(:disabled) {
    background: var(--brand-primary-hover);
  }

  .primary-btn:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }

  .error-banner {
    margin-top: 14px;
    padding: 10px 12px;
    background: #fef2f2;
    color: #b91c1c;
    border: 1px solid #fecaca;
    border-radius: var(--radius-sm);
    font-size: 0.85rem;
    line-height: 1.45;
  }
</style>
