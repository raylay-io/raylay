<script setup lang="ts">
import { computed, ref } from 'vue'

const tabs = [
  {
    id: 'call',
    label: 'Drop-in call',
    foot: 'Connects WebSocket, negotiates WebRTC, plays audio, and tracks speakers.',
    code: `import { joinCall } from '@raylay-io/client'

// Connect to a Raylay server (or pass your own transport)
const call = await joinCall({
  url: 'http://localhost:3801',
  token: roomAccessToken,
  mic: true,
})

call.on('peer.joined', ({ peerId }) => console.log(peerId))
call.on('speaking', ({ peerId, speaking }) => {
  console.log(peerId, speaking)
})
call.toggleMic()`,
  },
  {
    id: 'room',
    label: 'Room state',
    foot: 'Typed events, presence, shared JSON state, and automatic reconnect.',
    code: `import { RaylayClient } from '@raylay-io/client'

const client = new RaylayClient({
  url: 'ws://localhost:3802',
  token: hostToken,
  peerId: 'participant-a',
})

client.on('room:state', ({ state }) => console.log('State:', state))
client.on('connected', () => {
  client.setRoomState({ topic: 'Design review', step: 1 })
  client.relay('all', { type: 'chat', text: 'Ready to start' })
})
client.connect()`,
  },
  {
    id: 'qr',
    label: 'Direct P2P',
    foot: 'Direct browser-to-browser room without a server — your device is the host.',
    code: `import { EdgeMeshRoom } from '@raylay-io/client'

// Host creates a compact invite payload (no backend)
const host = new EdgeMeshRoom({ isHost: true })
const invite = await host.createOffer()

// Guest subscribes and joins with the invite
const guest = new EdgeMeshRoom({ isHost: false })
guest.on('room:state', ({ state }) => console.log('State:', state))
const answer = await guest.acceptOffer(invite)
await host.acceptAnswer(answer)

host.setRoomState({ round: 1, status: 'live' })`,
  },
  {
    id: 'react',
    label: 'React',
    foot: 'Thin React hook for audio/video calls, speaking detection, and mute controls.',
    code: `import { useMediaRoom } from '@raylay-io/client/react-media'

export function CallBar({ roomId, peerId, transport }) {
  const call = useMediaRoom({ roomId, peerId, transport, autoMic: true })

  return (
    <div>
      <span>{call.state} · {call.peers.length + 1} in call</span>
      <button onClick={call.toggleMic}>Mute</button>
      <button onClick={call.leave}>Leave</button>
    </div>
  )
}`,
  },
] as const

const active = ref<(typeof tabs)[number]['id']>('call')
const copied = ref(false)

const currentTab = computed(() => tabs.find((t) => t.id === active.value) ?? tabs[0])

function escapeHtml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Lightweight, deterministic syntax highlighter for the hero TypeScript snippets. */
function highlightTs(source: string): string {
  const tokenRe = /(\/\/[^\n]*|'[^']*'|\b(?:import|from|export|function|const|await|return|new|true|false)\b|\b(?:joinCall|RaylayClient|EdgeMeshRoom|useMediaRoom|console)\b)/g
  let out = ''
  let last = 0
  for (const match of source.matchAll(tokenRe)) {
    const idx = match.index ?? 0
    if (idx > last) out += escapeHtml(source.slice(last, idx))
    const tok = match[0]
    let cls = 'tok-fn'
    if (tok.startsWith('//')) cls = 'tok-cm'
    else if (tok.startsWith("'")) cls = 'tok-str'
    else if (/^(import|from|export|function|const|await|return|new|true|false)$/.test(tok)) cls = 'tok-kw'
    out += `<span class="${cls}">${escapeHtml(tok)}</span>`
    last = idx + tok.length
  }
  if (last < source.length) out += escapeHtml(source.slice(last))
  return out
}

const highlighted = computed(() => highlightTs(currentTab.value.code))

async function copyCode() {
  try {
    await navigator.clipboard.writeText(currentTab.value.code)
    copied.value = true
    setTimeout(() => { copied.value = false }, 1600)
  } catch {
    copied.value = false
  }
}
</script>

<template>
  <div class="rl-hero-code" aria-label="Raylay SDK quickstart snippet">
    <div class="rl-hero-code__bar">
      <div class="rl-hero-code__tabs" role="tablist">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          type="button"
          role="tab"
          :aria-selected="active === tab.id"
          :class="['rl-hero-code__tab', { 'is-active': active === tab.id }]"
          @click="active = tab.id"
        >
          {{ tab.label }}
        </button>
      </div>
      <button type="button" class="rl-hero-code__copy" @click="copyCode">
        {{ copied ? 'Copied' : 'Copy' }}
      </button>
    </div>
    <pre class="rl-hero-code__pre"><code v-html="highlighted" /></pre>
    <div class="rl-hero-code__foot">
      <span>{{ currentTab.foot }}</span>
    </div>
  </div>
</template>

<style scoped>
.rl-hero-code {
  width: 100%;
  max-width: 580px;
  border-radius: 12px;
  border: 0;
  background: #11151e;
  overflow: hidden;
  text-align: left;
}

.rl-hero-code__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px;
  background: #171c28;
}

.rl-hero-code__tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.rl-hero-code__tab {
  padding: 4px 10px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 500;
  color: #8f99ad;
  background: transparent;
  border: 1px solid transparent;
  cursor: pointer;
  transition: color 0.15s ease, background 0.15s ease;
}

.rl-hero-code__tab:hover {
  color: #e6ebf5;
}

.rl-hero-code__tab.is-active {
  color: #f5f7fb;
  background: rgba(255, 255, 255, 0.1);
}

.rl-hero-code__copy {
  padding: 4px 10px;
  border-radius: 7px;
  font-size: 12px;
  font-weight: 500;
  color: #9ca5b7;
  background: rgba(255, 255, 255, 0.06);
  border: 0;
  cursor: pointer;
  flex-shrink: 0;
  transition: color 0.15s ease, background 0.15s ease;
}

.rl-hero-code__copy:hover {
  color: #f5f7fb;
  background: rgba(255, 255, 255, 0.12);
}

.rl-hero-code__pre {
  margin: 0;
  padding: 18px 20px;
  height: 310px;
  box-sizing: border-box;
  overflow: auto;
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
  line-height: 1.62;
  color: #dbe4f5;
  background: transparent;
}

.rl-hero-code__pre :deep(.tok-kw) { color: #93c5fd; }
.rl-hero-code__pre :deep(.tok-str) { color: #86efac; }
.rl-hero-code__pre :deep(.tok-cm) { color: #74829c; font-style: italic; }
.rl-hero-code__pre :deep(.tok-fn) { color: #f8fafc; font-weight: 550; }

.rl-hero-code__foot {
  display: flex;
  align-items: center;
  padding: 10px 16px;
  background: #0d1017;
  font-size: 12px;
  color: #94a3b8;
}
</style>
