<script lang="ts">
  import { onMount } from 'svelte';
  import { Router, Route, navigate } from 'svelte-routing';
  import { fly } from 'svelte/transition';
  import { errorStore, networkStore } from './lib/stores';
  import { parseRoomIdFromUrl } from './utils';
  import Home from './routes/Home.svelte';
  import Room from './routes/Room.svelte';

  function handleGlobalError(error: Error): void {
    console.error('Global error:', error);
    errorStore.showError(error.message || '发生未知错误');
  }

  function handleOnline(): void {
    networkStore.setOnline();
    errorStore.showSuccess('网络已恢复连接');
  }

  function handleOffline(): void {
    networkStore.setOffline();
    errorStore.showWarning('当前网络已断开，恢复后将自动重连');
  }

  function handleUnhandledRejection(event: PromiseRejectionEvent): void {
    handleGlobalError(
      event.reason instanceof Error ? event.reason : new Error(String(event.reason))
    );
    event.preventDefault();
  }

  onMount(() => {
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('unhandledrejection', handleUnhandledRejection);

    // Support direct invite query links like `/?room=room-xxx` or `/?roomId=room-xxx`.
    if (window.location.pathname === '/' && window.location.search) {
      const targetRoomId = parseRoomIdFromUrl(window.location.href);
      if (targetRoomId) {
        navigate(`/room/${encodeURIComponent(targetRoomId)}`, { replace: true });
      }
    }

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('unhandledrejection', handleUnhandledRejection);
    };
  });
</script>

<div class="app-container">
  {#if !$networkStore.isOnline}
    <div class="network-status-banner" role="alert" transition:fly={{ y: -24, duration: 220 }}>
      <span>网络已断开，正在等待网络恢复…</span>
    </div>
  {/if}

  {#if $errorStore.toasts.length > 0}
    <div class="toast-stack" aria-live="polite">
      {#each $errorStore.toasts as toast (toast.id)}
        <div
          class="toast-item toast-{toast.level}"
          role={toast.level === 'error' ? 'alert' : 'status'}
          transition:fly={{ x: 24, duration: 200 }}
        >
          <span class="toast-message">{toast.message}</span>
          <button
            type="button"
            class="toast-close"
            aria-label="关闭通知"
            on:click={() => errorStore.dismiss(toast.id)}
          >
            ✕
          </button>
        </div>
      {/each}
    </div>
  {/if}

  <Router>
    <Route path="/" component={Home} />
    <Route path="/room/:roomId" let:params>
      <Room roomId={params.roomId} />
    </Route>
    <Route path="*">
      <Home />
    </Route>
  </Router>
</div>

<style>
  .app-container {
    width: 100%;
    height: 100%;
    position: relative;
    overflow: hidden;
  }

  .network-status-banner {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    background: var(--warning);
    color: #fff;
    padding: 8px 16px;
    text-align: center;
    font-size: 0.85rem;
    font-weight: 600;
    z-index: 10000;
    box-shadow: var(--shadow-sm);
  }

  .toast-stack {
    position: fixed;
    top: 68px;
    right: 16px;
    z-index: 9999;
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: min(380px, calc(100vw - 32px));
    pointer-events: none;
  }

  .toast-item {
    pointer-events: auto;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    padding: 12px 14px;
    border-radius: var(--radius-md);
    color: #fff;
    font-size: 0.875rem;
    line-height: 1.45;
    box-shadow: var(--shadow-md);
    border: 1px solid rgba(255, 255, 255, 0.14);
  }

  .toast-error {
    background: #dc2626;
  }

  .toast-warning {
    background: #d97706;
  }

  .toast-success {
    background: #15803d;
  }

  .toast-info {
    background: #1e293b;
  }

  .toast-message {
    flex: 1;
    word-break: break-word;
  }

  .toast-close {
    background: transparent;
    border: none;
    color: rgba(255, 255, 255, 0.85);
    cursor: pointer;
    font-size: 0.9rem;
    line-height: 1;
    padding: 2px 4px;
    border-radius: 4px;
    flex-shrink: 0;
  }

  .toast-close:hover {
    background: rgba(255, 255, 255, 0.18);
    color: #fff;
  }
</style>
