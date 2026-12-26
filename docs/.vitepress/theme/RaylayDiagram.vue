<script setup lang="ts">
defineProps<{
  name: 'spectrum' | 'concepts' | 'lifecycle' | 'media'
  caption?: string
}>()
</script>

<template>
  <figure class="rl-diagram">
    <!-- 1. Deployment Spectrum -->
    <svg
      v-if="name === 'spectrum'"
      viewBox="0 0 880 210"
      role="img"
      aria-label="Raylay deployment spectrum from zero-server QR to self-hosted server"
      class="rl-diagram__svg"
    >
      <defs>
        <marker id="rl-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--rl-diag-arrow)" />
        </marker>
      </defs>

      <!-- Track line -->
      <line x1="60" y1="36" x2="820" y2="36" stroke="var(--rl-diag-stroke)" stroke-width="2" stroke-dasharray="4 4" />
      <text x="60" y="22" class="d-eyebrow">ZERO INFRASTRUCTURE</text>
      <text x="820" y="22" text-anchor="end" class="d-eyebrow">FULL SELF-HOSTED PLATFORM</text>

      <!-- 4 stages -->
      <g transform="translate(20, 52)">
        <rect width="195" height="136" rx="12" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <rect x="14" y="14" width="66" height="20" rx="10" fill="var(--rl-diag-pill-bg)" />
        <text x="47" y="28" text-anchor="middle" class="d-pill">0 SERVERS</text>
        <text x="14" y="58" class="d-title">QR / EdgeMesh</text>
        <text x="14" y="78" class="d-body">Direct browser-to-browser</text>
        <text x="14" y="94" class="d-body">WebRTC data over QR.</text>
        <text x="14" y="120" class="d-code">EdgeMesh</text>
      </g>

      <line x1="218" y1="120" x2="236" y2="120" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-end="url(#rl-arrow)" />

      <g transform="translate(240, 52)">
        <rect width="195" height="136" rx="12" fill="var(--rl-diag-card-accent)" stroke="var(--rl-diag-stroke-accent)" />
        <rect x="14" y="14" width="102" height="20" rx="10" fill="var(--rl-diag-pill-bg)" />
        <text x="65" y="28" text-anchor="middle" class="d-pill">YOUR BACKEND</text>
        <text x="14" y="58" class="d-title">Drop-in Calls</text>
        <text x="14" y="78" class="d-body">Plug into any WebSocket or</text>
        <text x="14" y="94" class="d-body">message bus. No Raylay server.</text>
        <text x="14" y="120" class="d-code">joinCall + TransportAdapter</text>
      </g>

      <line x1="438" y1="120" x2="456" y2="120" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-end="url(#rl-arrow)" />

      <g transform="translate(460, 52)">
        <rect width="195" height="136" rx="12" fill="var(--rl-diag-card-green)" stroke="var(--rl-diag-stroke-green)" />
        <rect x="14" y="14" width="78" height="20" rx="10" fill="var(--rl-diag-pill-bg)" />
        <text x="53" y="28" text-anchor="middle" class="d-pill">1 LAPTOP</text>
        <text x="14" y="58" class="d-title">LAN Server</text>
        <text x="14" y="78" class="d-body">Local HTTPS + QR for</text>
        <text x="14" y="94" class="d-body">workshops &amp; lecture halls.</text>
        <text x="14" y="120" class="d-code">Server + HTTPS</text>
      </g>

      <line x1="658" y1="120" x2="676" y2="120" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-end="url(#rl-arrow)" />

      <g transform="translate(680, 52)">
        <rect width="180" height="136" rx="12" fill="var(--rl-diag-card-amber)" stroke="var(--rl-diag-stroke-amber)" />
        <rect x="14" y="14" width="88" height="20" rx="10" fill="var(--rl-diag-pill-bg)" />
        <text x="58" y="28" text-anchor="middle" class="d-pill">SELF-HOSTED</text>
        <text x="14" y="58" class="d-title">Raylay Server</text>
        <text x="14" y="78" class="d-body">Bun binary / Docker, SQLite,</text>
        <text x="14" y="94" class="d-body">TURN credentials, webhooks.</text>
        <text x="14" y="120" class="d-code">Server + optional SFU</text>
      </g>
    </svg>

    <!-- 2. Core Concepts Map -->
    <svg
      v-else-if="name === 'concepts'"
      viewBox="0 114 880 196"
      role="img"
      aria-label="Core Raylay concepts: Server Room, Client SDK, and Media Room"
      class="rl-diagram__svg"
    >
      <defs>
        <marker id="rl-arrow-c" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--rl-diag-arrow)" />
        </marker>
      </defs>

      <!-- Bottom left: Server Room -->
      <g transform="translate(20, 132)">
        <rect width="380" height="160" rx="12" fill="var(--rl-diag-card-amber)" stroke="var(--rl-diag-stroke-amber)" />
        <text x="18" y="26" class="d-eyebrow">SERVER RUNTIME (HTTP :3801 · WS :3802)</text>
        <text x="18" y="48" class="d-title">Server Room</text>
        <text x="18" y="66" class="d-body">Created via POST /create-room. Owns auth &amp; routing.</text>

        <rect x="18" y="80" width="166" height="30" rx="6" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="101" y="99" text-anchor="middle" class="d-sub">Tokens &amp; 4 Peer Roles</text>

        <rect x="196" y="80" width="166" height="30" rx="6" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="279" y="99" text-anchor="middle" class="d-sub">Shared JSON State</text>

        <rect x="18" y="118" width="166" height="30" rx="6" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="101" y="137" text-anchor="middle" class="d-sub">Ephemeral Presence</text>

        <rect x="196" y="118" width="166" height="30" rx="6" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="279" y="137" text-anchor="middle" class="d-sub">Relay · Broadcast · Signal</text>
      </g>

      <!-- Bidirectional WS arrow -->
      <line x1="406" y1="204" x2="474" y2="204" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-start="url(#rl-arrow-c)" marker-end="url(#rl-arrow-c)" />
      <text x="440" y="194" text-anchor="middle" class="d-edge">WebSocket</text>
      <text x="440" y="220" text-anchor="middle" class="d-edge">+ tokens</text>

      <!-- Bottom right: Client SDK -->
      <g transform="translate(480, 132)">
        <rect width="380" height="160" rx="12" fill="var(--rl-diag-card-green)" stroke="var(--rl-diag-stroke-green)" />
        <text x="18" y="26" class="d-eyebrow">BROWSER / APP (@raylay-io/client)</text>
        <text x="18" y="48" class="d-title">Client SDK &amp; Media Room</text>
        <text x="18" y="66" class="d-body">Framework-agnostic core + thin React &amp; Vue hooks.</text>

        <rect x="18" y="80" width="166" height="30" rx="6" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="101" y="99" text-anchor="middle" class="d-sub">RaylayClient (WS)</text>

        <rect x="196" y="80" width="166" height="30" rx="6" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="279" y="99" text-anchor="middle" class="d-sub">Room / joinCall (Media)</text>

        <rect x="18" y="118" width="166" height="30" rx="6" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="101" y="137" text-anchor="middle" class="d-sub">DataChannels / EdgeMesh</text>

        <rect x="196" y="118" width="166" height="30" rx="6" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="279" y="137" text-anchor="middle" class="d-sub">AudioSink · Levels · ICE</text>
      </g>
    </svg>

    <!-- 3. Connection State Machine -->
    <svg
      v-else-if="name === 'lifecycle'"
      viewBox="0 0 880 185"
      role="img"
      aria-label="RaylayClient connection state machine"
      class="rl-diagram__svg"
    >
      <defs>
        <marker id="rl-arrow-l" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--rl-diag-arrow)" />
        </marker>
      </defs>

      <!-- Main happy path row -->
      <g transform="translate(24, 28)">
        <rect width="150" height="48" rx="10" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="75" y="29" text-anchor="middle" class="d-code-lg">disconnected</text>
      </g>
      <line x1="176" y1="52" x2="232" y2="52" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-end="url(#rl-arrow-l)" />
      <text x="204" y="44" text-anchor="middle" class="d-edge">connect()</text>

      <g transform="translate(238, 28)">
        <rect width="150" height="48" rx="10" fill="var(--rl-diag-card-accent)" stroke="var(--rl-diag-stroke-accent)" />
        <text x="75" y="29" text-anchor="middle" class="d-code-lg">connecting</text>
      </g>
      <line x1="390" y1="52" x2="446" y2="52" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-end="url(#rl-arrow-l)" />
      <text x="418" y="44" text-anchor="middle" class="d-edge">WS open</text>

      <g transform="translate(452, 28)">
        <rect width="150" height="48" rx="10" fill="var(--rl-diag-card-accent)" stroke="var(--rl-diag-stroke-accent)" />
        <text x="75" y="29" text-anchor="middle" class="d-code-lg">connected</text>
      </g>
      <line x1="604" y1="52" x2="660" y2="52" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-end="url(#rl-arrow-l)" />
      <text x="632" y="44" text-anchor="middle" class="d-edge">auth ok</text>

      <g transform="translate(666, 28)">
        <rect width="186" height="48" rx="10" fill="var(--rl-diag-card-green)" stroke="var(--rl-diag-stroke-green)" stroke-width="1.5" />
        <text x="93" y="25" text-anchor="middle" class="d-code-lg">authenticated</text>
        <text x="93" y="40" text-anchor="middle" class="d-sub">Ready for traffic</text>
      </g>

      <!-- Reconnecting branch -->
      <path d="M 759 78 L 759 138 L 606 138" fill="none" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-end="url(#rl-arrow-l)" />
      <text x="748" y="114" text-anchor="end" class="d-edge">network drop</text>

      <g transform="translate(452, 114)">
        <rect width="150" height="48" rx="10" fill="var(--rl-diag-card-amber)" stroke="var(--rl-diag-stroke-amber)" />
        <text x="75" y="25" text-anchor="middle" class="d-code-lg">reconnecting</text>
        <text x="75" y="40" text-anchor="middle" class="d-sub">backoff + jitter</text>
      </g>

      <!-- Retry back to connecting -->
      <path d="M 450 138 L 313 138 L 313 80" fill="none" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-end="url(#rl-arrow-l)" />
      <text x="380" y="130" text-anchor="middle" class="d-edge">retry timer</text>

      <!-- Auth error / max attempts to disconnected -->
      <path d="M 450 148 L 99 148 L 99 80" fill="none" stroke="var(--rl-diag-stroke)" stroke-width="1.5" stroke-dasharray="4 3" marker-end="url(#rl-arrow-l)" />
      <text x="200" y="166" text-anchor="middle" class="d-edge">disconnect() / auth error / max attempts</text>
    </svg>

    <!-- 4. Media Topology -->
    <svg
      v-else-if="name === 'media'"
      viewBox="0 0 880 230"
      role="img"
      aria-label="Media topology: P2P mesh for small groups and automatic SFU escalation for larger rooms"
      class="rl-diagram__svg"
    >
      <defs>
        <marker id="rl-arrow-m" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--rl-diag-arrow)" />
        </marker>
      </defs>

      <!-- Left: Mesh -->
      <g transform="translate(20, 18)">
        <rect width="380" height="194" rx="12" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="18" y="26" class="d-eyebrow">SMALL GROUPS (DEFAULT · ≤ meshThreshold)</text>
        <text x="18" y="46" class="d-title">Direct P2P Mesh</text>
        <text x="18" y="64" class="d-body">Browsers exchange media directly. Lowest latency, zero media server.</text>

        <rect x="30" y="88" width="90" height="34" rx="8" fill="var(--rl-diag-card-accent)" stroke="var(--rl-diag-stroke-accent)" />
        <text x="75" y="109" text-anchor="middle" class="d-sub">Peer A</text>

        <rect x="260" y="88" width="90" height="34" rx="8" fill="var(--rl-diag-card-accent)" stroke="var(--rl-diag-stroke-accent)" />
        <text x="305" y="109" text-anchor="middle" class="d-sub">Peer B</text>

        <rect x="145" y="144" width="90" height="34" rx="8" fill="var(--rl-diag-card-accent)" stroke="var(--rl-diag-stroke-accent)" />
        <text x="190" y="165" text-anchor="middle" class="d-sub">Peer C</text>

        <line x1="122" y1="105" x2="258" y2="105" stroke="var(--rl-diag-stroke-accent)" stroke-width="1.5" />
        <line x1="95" y1="124" x2="155" y2="144" stroke="var(--rl-diag-stroke-accent)" stroke-width="1.5" />
        <line x1="285" y1="124" x2="225" y2="144" stroke="var(--rl-diag-stroke-accent)" stroke-width="1.5" />
      </g>

      <!-- Escalation arrow -->
      <line x1="408" y1="115" x2="472" y2="115" stroke="var(--rl-diag-arrow)" stroke-width="1.5" marker-end="url(#rl-arrow-m)" />
      <text x="440" y="102" text-anchor="middle" class="d-edge">auto mode</text>
      <text x="440" y="132" text-anchor="middle" class="d-edge">if SFU URL set</text>

      <!-- Right: SFU -->
      <g transform="translate(480, 18)">
        <rect width="380" height="194" rx="12" fill="var(--rl-diag-card)" stroke="var(--rl-diag-stroke)" />
        <text x="18" y="26" class="d-eyebrow">LARGER GROUPS (EXPERIMENTAL · sfu/)</text>
        <text x="18" y="46" class="d-title">Server-Side SFU</text>
        <text x="18" y="64" class="d-body">Each peer uploads once; SFU forwards RTP tracks to the room.</text>

        <rect x="135" y="84" width="110" height="38" rx="8" fill="var(--rl-diag-card-amber)" stroke="var(--rl-diag-stroke-amber)" />
        <text x="190" y="107" text-anchor="middle" class="d-title-sm">Raylay SFU</text>

        <rect x="20" y="146" width="76" height="30" rx="7" fill="var(--rl-diag-card-green)" stroke="var(--rl-diag-stroke-green)" />
        <text x="58" y="165" text-anchor="middle" class="d-sub">Peer A</text>

        <rect x="110" y="146" width="76" height="30" rx="7" fill="var(--rl-diag-card-green)" stroke="var(--rl-diag-stroke-green)" />
        <text x="148" y="165" text-anchor="middle" class="d-sub">Peer B</text>

        <rect x="200" y="146" width="76" height="30" rx="7" fill="var(--rl-diag-card-green)" stroke="var(--rl-diag-stroke-green)" />
        <text x="238" y="165" text-anchor="middle" class="d-sub">Peer C</text>

        <rect x="290" y="146" width="76" height="30" rx="7" fill="var(--rl-diag-card-green)" stroke="var(--rl-diag-stroke-green)" />
        <text x="328" y="165" text-anchor="middle" class="d-sub">Peer N</text>

        <line x1="65" y1="145" x2="155" y2="123" stroke="var(--rl-diag-stroke-green)" stroke-width="1.4" />
        <line x1="150" y1="145" x2="178" y2="123" stroke="var(--rl-diag-stroke-green)" stroke-width="1.4" />
        <line x1="235" y1="145" x2="205" y2="123" stroke="var(--rl-diag-stroke-green)" stroke-width="1.4" />
        <line x1="322" y1="145" x2="228" y2="123" stroke="var(--rl-diag-stroke-green)" stroke-width="1.4" />
      </g>
    </svg>

    <figcaption v-if="caption" class="rl-diagram__caption">{{ caption }}</figcaption>
  </figure>
</template>

<style scoped>
.rl-diagram {
  margin: 24px 0;
  padding: 16px;
  border-radius: 14px;
  border: 1px solid var(--rl-border-subtle);
  background: var(--rl-diag-bg);
}

.rl-diagram__svg {
  display: block;
  width: 100%;
  height: auto;
  font-family: var(--vp-font-family-base);
}

.rl-diagram__caption {
  margin-top: 10px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--vp-c-text-3);
  text-align: center;
}

.d-eyebrow {
  font-size: 9.5px;
  font-weight: 650;
  letter-spacing: 0.08em;
  fill: var(--rl-diag-muted);
}

.d-pill {
  font-size: 9.5px;
  font-weight: 650;
  letter-spacing: 0.05em;
  fill: var(--rl-diag-pill-text);
}

.d-title {
  font-size: 15px;
  font-weight: 650;
  fill: var(--rl-diag-text);
}

.d-title-sm {
  font-size: 13px;
  font-weight: 600;
  fill: var(--rl-diag-text);
}

.d-body {
  font-size: 11.5px;
  fill: var(--rl-diag-muted);
}

.d-sub {
  font-size: 11px;
  font-weight: 500;
  fill: var(--rl-diag-muted);
}

.d-code {
  font-family: var(--vp-font-family-mono);
  font-size: 10.5px;
  font-weight: 550;
  fill: var(--vp-c-brand-1);
}

.d-code-lg {
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
  font-weight: 600;
  fill: var(--rl-diag-text);
}

.d-edge {
  font-size: 10.5px;
  font-weight: 500;
  fill: var(--rl-diag-muted);
}
</style>
