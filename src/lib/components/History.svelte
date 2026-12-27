<script lang="ts">
  import Artwork from "./Artwork.svelte";
  import Icon from "./Icon.svelte";
  import type { HistoryItem } from "$lib/history.ts";
  let { open = $bindable(), items, onclear }: { open: boolean; items: HistoryItem[]; onclear: () => void } = $props();

  function ago(t: number): string {
    const s = (Date.now() - t) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return new Date(t).toLocaleDateString();
  }
</script>

{#if open}
  <button class="scrim" aria-label="Close history" onclick={() => (open = false)}></button>
  <aside class="panel" aria-label="History">
    <header>
      <h2>History</h2>
      <button class="close" aria-label="Close" onclick={() => (open = false)}><Icon name="x" size={18} /></button>
    </header>
    {#if items.length === 0}
      <p class="empty">Songs you find appear here. They stay on this device.</p>
    {:else}
      <ul>
        {#each items as it (it.at)}
          <li>
            <Artwork seed={it.id} size={44} />
            <div><strong>{it.title}</strong><span>{it.artist}</span></div>
            <time>{ago(it.at)}</time>
          </li>
        {/each}
      </ul>
      <button class="clear" onclick={onclear}>Clear history</button>
    {/if}
  </aside>
{/if}

<style>
  .scrim { position: fixed; inset: 0; background: rgba(15, 19, 36, 0.18); z-index: 30; }
  .panel {
    position: fixed; top: 12px; right: 12px; bottom: 12px; width: min(380px, calc(100vw - 24px)); z-index: 31;
    background: #fff; border: 1px solid var(--line); border-radius: 18px; padding: 18px 18px 12px;
    box-shadow: 0 24px 60px -20px rgba(20, 30, 80, 0.35); display: flex; flex-direction: column; overflow: auto;
  }
  header { display: flex; justify-content: space-between; align-items: center; }
  h2 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
  .close { padding: 6px; border-radius: 50%; }
  .empty { color: var(--muted); font-size: 15px; }
  ul { list-style: none; margin: 14px 0 0; padding: 0; }
  li { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--line); }
  li div { display: flex; flex-direction: column; min-width: 0; flex: 1; }
  li strong { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  li span, time { color: var(--muted); font-size: 13px; }
  .clear { margin-top: 12px; align-self: center; color: var(--muted); font-size: 14px; padding: 6px 10px; }
</style>
