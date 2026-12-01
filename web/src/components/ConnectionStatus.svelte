<script lang="ts">
  import { onMount } from 'svelte';
  import { avesService, type ConnectionState } from '../services/avesService';
  import { slide } from 'svelte/transition';

  const { connectionState, peerStates, peerStatsMap } = avesService;

  let showDetails = false;
  let containerEl: HTMLDivElement | null = null;

  function toggleDetails() {
    showDetails = !showDetails;
  }

  function handleWindowClick(event: MouseEvent) {
    if (showDetails && containerEl && !containerEl.contains(event.target as Node)) {
      showDetails = false;
    }
  }

  function handleWindowKeydown(event: KeyboardEvent) {
    if (showDetails && event.key === 'Escape') {
      showDetails = false;
    }
  }

  onMount(() => {
    window.addEventListener('click', handleWindowClick);
    window.addEventListener('keydown', handleWindowKeydown);
    return () => {
      window.removeEventListener('click', handleWindowClick);
      window.removeEventListener('keydown', handleWindowKeydown);
    };
  });

  function getStateColor(state: ConnectionState): string {
    switch (state) {
      case 'connected':
        return '#22c55e';
      case 'connecting':
      case 'reconnecting':
        return '#f59e0b';
      case 'failed':
        return '#ef4444';
      case 'disconnected':
      default:
        return '#94a3b8';
    }
  }

  function getStateText(state: ConnectionState): string {
    switch (state) {
      case 'connected':
        return '已连接';
      case 'connecting':
        return '连接中';
      case 'reconnecting':
        return '重连中';
      case 'failed':
        return '连接异常';
      case 'disconnected':
      default:
        return '未连接';
    }
  }

  function getPeerStateText(state: RTCPeerConnectionState): string {
    switch (state) {
      case 'connected':
        return '已连通';
      case 'connecting':
        return '协商中';
      case 'new':
        return '初始化';
      case 'disconnected':
        return '网络波动';
      case 'failed':
        return '连接失败';
      case 'closed':
      default:
        return '已断开';
    }
  }

  function getPeerStateColor(state: RTCPeerConnectionState): string {
    switch (state) {
      case 'connected':
        return '#16a34a';
      case 'connecting':
      case 'new':
        return '#2563eb';
      case 'failed':
        return '#dc2626';
      case 'disconnected':
        return '#d97706';
      case 'closed':
      default:
        return '#64748b';
    }
  }

  function getDataChannelStateText(state: RTCDataChannelState | 'closed'): string {
    switch (state) {
      case 'open':
        return '就绪';
      case 'connecting':
        return '连接中';
      case 'closing':
        return '关闭中';
      case 'closed':
      default:
        return '未就绪';
    }
  }

  function getDataChannelStateColor(state: RTCDataChannelState | 'closed'): string {
    switch (state) {
      case 'open':
        return '#16a34a';
      case 'connecting':
        return '#2563eb';
      case 'closing':
        return '#d97706';
      case 'closed':
      default:
        return '#64748b';
    }
  }

  function formatCandidateType(type?: string): string {
    switch (type) {
      case 'host':
        return '局域网直连';
      case 'srflx':
      case 'prflx':
        return 'NAT 穿透';
      case 'relay':
        return 'TURN 中继';
      default:
        return '检测中';
    }
  }
</script>

<div class="connection-status" bind:this={containerEl}>
  <button
    type="button"
    class="status-button"
    aria-expanded={showDetails}
    aria-haspopup="true"
    on:click|stopPropagation={toggleDetails}
    style="--state-color: {getStateColor($connectionState)}"
  >
    <span class="status-dot" aria-hidden="true"></span>
    <span class="status-text">{getStateText($connectionState)}</span>
    <span class="expand-icon" aria-hidden="true">{showDetails ? '▴' : '▾'}</span>
  </button>

  {#if showDetails}
    <div class="status-details" role="region" aria-label="连接与网络质量详情" transition:slide={{ duration: 160 }}>
      <div class="details-header">
        <h4>网络与连接质量</h4>
      </div>

      <div class="signaling-status">
        <div class="status-row">
          <span class="label">信令通道</span>
          <span class="value" style="color: {getStateColor($connectionState)}">
            {getStateText($connectionState)}
          </span>
        </div>
      </div>

      {#if $peerStates.size > 0}
        <div class="peer-connections">
          <h5>P2P 成员链路 ({$peerStates.size})</h5>
          {#each Array.from($peerStates.values()) as peer (peer.peerId)}
            {@const stats = $peerStatsMap.get(peer.peerId)}
            <div class="peer-item">
              <div class="peer-name" title={peer.peerName}>{peer.peerName}</div>
              <div class="peer-states">
                <div class="peer-state">
                  <span class="state-label">媒体连接</span>
                  <span
                    class="state-badge"
                    style="background-color: {getPeerStateColor(peer.connectionState)}"
                  >
                    {getPeerStateText(peer.connectionState)}
                  </span>
                </div>
                <div class="peer-state">
                  <span class="state-label">消息 / 文件通道</span>
                  <span
                    class="state-badge"
                    style="background-color: {getDataChannelStateColor(peer.dataChannelState)}"
                  >
                    {getDataChannelStateText(peer.dataChannelState)}
                  </span>
                </div>
                {#if stats}
                  <div class="peer-state">
                    <span class="state-label">网络延迟 / 路由</span>
                    <span class="stats-meta">
                      {stats.rttMs !== null ? `${Math.round(stats.rttMs)} ms` : '--'} · {formatCandidateType(stats.candidatePairType)}
                    </span>
                  </div>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {:else if $connectionState === 'connected'}
        <div class="no-peers">
          <p>暂无其他成员加入，分享房间链接即可开始协作</p>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .connection-status {
    position: relative;
    z-index: 20;
    flex: 0 0 auto;
  }

  .status-button {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 6px 12px;
    background: rgba(30, 41, 59, 0.9);
    color: var(--text-on-dark);
    border: 1px solid rgba(148, 163, 184, 0.28);
    border-radius: var(--radius-pill);
    cursor: pointer;
    transition: background 0.18s ease, border-color 0.18s ease;
    font-size: 0.82rem;
    font-weight: 600;
  }

  .status-button:hover {
    background: rgba(51, 65, 85, 0.95);
    border-color: var(--state-color);
  }

  .status-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--state-color);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--state-color) 24%, transparent);
    flex-shrink: 0;
  }

  .status-text {
    white-space: nowrap;
  }

  .expand-icon {
    font-size: 0.72rem;
    color: var(--text-on-dark-muted);
  }

  .status-details {
    position: absolute;
    top: calc(100% + 8px);
    right: 0;
    width: min(320px, calc(100vw - 24px));
    background: var(--bg-surface);
    color: var(--text-primary);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-md);
    box-shadow: var(--shadow-lg);
    overflow: hidden;
  }

  .details-header {
    padding: 11px 14px;
    background: var(--bg-surface-muted);
    border-bottom: 1px solid var(--border-subtle);
  }

  .details-header h4 {
    margin: 0;
    font-size: 0.88rem;
    font-weight: 700;
  }

  .signaling-status {
    padding: 10px 14px;
    border-bottom: 1px solid var(--border-subtle);
  }

  .status-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 0.82rem;
  }

  .label {
    color: var(--text-secondary);
  }

  .value {
    font-weight: 700;
  }

  .peer-connections {
    padding: 10px 14px;
    max-height: 280px;
    overflow-y: auto;
  }

  .peer-connections h5 {
    margin: 0 0 8px 0;
    font-size: 0.78rem;
    color: var(--text-muted);
  }

  .peer-item {
    padding: 9px 10px;
    background: var(--bg-surface-muted);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-sm);
    margin-bottom: 8px;
  }

  .peer-item:last-child {
    margin-bottom: 0;
  }

  .peer-name {
    font-size: 0.86rem;
    font-weight: 600;
    margin-bottom: 6px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .peer-states {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  .peer-state {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 0.78rem;
    gap: 8px;
  }

  .state-label {
    color: var(--text-secondary);
  }

  .state-badge {
    padding: 2px 8px;
    border-radius: var(--radius-pill);
    color: #fff;
    font-size: 0.72rem;
    font-weight: 600;
  }

  .stats-meta {
    color: var(--text-primary);
    font-weight: 600;
    font-size: 0.75rem;
  }

  .no-peers {
    padding: 16px 14px;
    text-align: center;
  }

  .no-peers p {
    margin: 0;
    color: var(--text-muted);
    font-size: 0.82rem;
  }
</style>
