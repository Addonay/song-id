<script lang="ts">
  let { text, progress = -1, visible }: { text: string; progress?: number; visible: boolean } = $props();
</script>

<div class={["toast", visible && "show"]} role="status" aria-live="polite">
  {#if progress >= 0 && progress < 1}
    <svg class="ring" width="18" height="18" viewBox="0 0 20 20" aria-hidden="true">
      <circle cx="10" cy="10" r="8" stroke="#e3e8fb" stroke-width="3" fill="none" />
      <circle cx="10" cy="10" r="8" stroke="var(--accent)" stroke-width="3" fill="none" stroke-linecap="round"
        stroke-dasharray={2 * Math.PI * 8} stroke-dashoffset={2 * Math.PI * 8 * (1 - progress)} transform="rotate(-90 10 10)" />
    </svg>
  {:else}
    <span class="dot" aria-hidden="true"></span>
  {/if}
  <span>{text}</span>
</div>

<style>
  .toast {
    position: fixed; left: 50%; bottom: 22px; transform: translate(-50%, 16px); opacity: 0; pointer-events: none;
    display: inline-flex; align-items: center; gap: 10px; padding: 10px 16px 10px 12px; border-radius: 999px;
    background: #fff; border: 1px solid var(--line); box-shadow: 0 10px 30px -12px rgba(20, 30, 80, 0.3);
    font-size: 14px; color: var(--ink); transition: opacity 0.25s, transform 0.25s; white-space: nowrap; z-index: 20;
  }
  .toast.show { opacity: 1; transform: translate(-50%, 0); }
  .ring circle:last-child { transition: stroke-dashoffset 0.2s; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--accent); margin: 0 5px; }
</style>
