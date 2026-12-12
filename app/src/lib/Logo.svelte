<script lang="ts">
  /** Ply's mark: a knight. `size` is its height in px. */
  let { size = 24 }: { size?: number } = $props();
</script>

<svg class="logo" viewBox="120 84 272 348" height={size} width={(size * 272) / 348} aria-hidden="true">
  <rect x="136" y="394" width="240" height="36" rx="14" fill="var(--birch-3)" />
  <rect x="160" y="360" width="192" height="40" rx="14" fill="var(--sun)" />
  <path fill="var(--birch)" d="M176 362 C180 318 214 290 246 262 L156 280 Q122 276 126 240 L212 156 L248 100 Q258 86 268 98 L290 128 C350 150 384 262 344 362 Z" />
  <circle cx="220" cy="190" r="13" fill="#131734" />
</svg>

<style>
  .logo { display: block; flex: none; transform-origin: 50% 100%; transition: transform 400ms var(--spring); }
</style>
