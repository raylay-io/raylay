<script setup lang="ts">
import { withBase } from 'vitepress'
import RaylayDiagram from './RaylayDiagram.vue'

const useCases = [
  {
    title: 'Embed calls in an existing app',
    desc: 'Add 1:1 and small-group audio/video calls over your own WebSocket or message bus with call invites, autoplay recovery, speaking detection, and TURN refresh.',
    href: '/calls',
    link: 'Calls guide →',
  },
  {
    title: 'Build collaborative rooms',
    desc: 'Sync shared JSON state, ephemeral presence, peer roles, and typed events with automatic reconnect and framework-free TypeScript, React, and Vue bindings.',
    href: '/rooms-and-state',
    link: 'Rooms & state guide →',
  },
  {
    title: 'Route group calls',
    desc: 'Start with a direct mesh, then configure the experimental SFU to forward media between participants.',
    href: '/media-sessions',
    link: 'Media sessions →',
  },
  {
    title: 'Run direct P2P and local-network rooms',
    desc: 'Connect nearby devices directly over WebRTC without a backend (EdgeMesh) or host an interactive lecture or workshop from one laptop over LAN HTTPS.',
    href: '/edge',
    link: 'Direct P2P & LAN guide →',
  },
] as const
</script>

<template>
  <div class="rl-home-wrap">
    <section class="rl-section">
      <div class="rl-section-head">
        <h2 class="rl-section-title">Start with the layer you need</h2>
        <p class="rl-section-sub">
          Use your existing signaling channel, connect devices directly or run Raylay Server.
        </p>
      </div>

      <div class="rl-card-grid">
        <a v-for="item in useCases" :key="item.href" class="rl-card" :href="withBase(item.href)">
          <div>
            <div class="rl-card-title">{{ item.title }}</div>
            <p class="rl-card-desc">{{ item.desc }}</p>
          </div>
          <span class="rl-card-link">{{ item.link }}</span>
        </a>
      </div>
    </section>

    <section class="rl-section">
      <div class="rl-section-head">
        <h2 class="rl-section-title">One room model across every topology</h2>
        <p class="rl-section-sub">
          Every mode shares the same vocabulary: participants, roles, events, shared state, and optional WebRTC media.
        </p>
      </div>

      <RaylayDiagram
        name="spectrum"
        caption="Choose the smallest operational footprint that fits your scenario — from static HTML to a self-hosted Bun server with SQLite, TURN, and optional SFU."
      />
    </section>

    <section class="rl-section">
      <div class="rl-section-head">
        <h2 class="rl-section-title">What you can run</h2>
      </div>

      <div class="rl-strip-grid">
        <div class="rl-strip-item">
          <h3>Client SDK</h3>
          <p>
            Pure TypeScript core (<code>@raylay-io/client</code>) with zero UI dependencies, predictable lifecycle guards, and thin React and Vue adapters.
          </p>
          <a :href="withBase('/client-sdk')">Browse SDK →</a>
        </div>
        <div class="rl-strip-item">
          <h3>Self-hosted Server</h3>
          <p>
            Compiles to a single Bun binary or Docker image with HTTP/WS rooms, SQLite persistence, ephemeral TURN credentials, webhooks, and optional SFU.
          </p>
          <a :href="withBase('/deployment')">Self-hosting guide →</a>
        </div>
        <div class="rl-strip-item">
          <h3>Two participants</h3>
          <p>
            Watch one participant change a slide and the other confirm it. Run both clients in a single terminal.
          </p>
          <a :href="withBase('/getting-started')">Run the example →</a>
        </div>
      </div>
    </section>
  </div>
</template>
