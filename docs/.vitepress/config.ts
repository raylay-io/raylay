import { defineConfig } from 'vitepress';

const base = process.env.DOCS_BASE ?? '/';

export default defineConfig({
  title: 'Raylay',
  description: 'TypeScript SDK and self-hosted server for shared rooms, calls and direct connections.',
  base,
  lang: 'en-US',
  lastUpdated: true,
  head: [['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}logo.svg` }]],
  themeConfig: {
    logo: {
      light: '/raylay-wordmark.svg',
      dark: '/raylay-wordmark-dark.svg',
      alt: 'Raylay',
    },
    siteTitle: false,
    nav: [
      { text: 'Overview', link: '/overview' },
      { text: 'Quickstart', link: '/getting-started' },
      { text: 'Use cases', link: '/use-cases' },
      { text: 'SDK', link: '/client-sdk' },
    ],
    sidebar: [
      {
        text: 'Overview',
        items: [
          { text: 'What is Raylay', link: '/overview' },
          { text: 'Use cases', link: '/use-cases' },
          { text: 'Core concepts', link: '/concepts' },
          { text: 'When to choose Raylay', link: '/comparison' },
        ],
      },
      {
        text: 'Get started',
        items: [
          { text: 'Quickstart', link: '/getting-started' },
        ],
      },
      {
        text: 'Guides',
        items: [
          { text: 'Embed calls in your app', link: '/calls' },
          { text: 'Collaborative rooms & state', link: '/rooms-and-state' },
          { text: 'Media sessions & SFU', link: '/media-sessions' },
          { text: 'Edge & zero-server QR', link: '/edge' },
        ],
      },
      {
        text: 'Client SDK',
        items: [
          { text: 'SDK overview', link: '/client-sdk' },
          { text: 'Core SDK', link: '/client-sdk-core' },
          { text: 'React', link: '/client-sdk-react' },
          { text: 'Vue', link: '/client-sdk-vue' },
        ],
      },
      {
        text: 'Protocol & Server',
        items: [
          { text: 'HTTP API', link: '/http-api' },
          { text: 'WebSocket API', link: '/websocket-api' },
          { text: 'Presence', link: '/presence' },
          { text: 'Lifecycle hooks', link: '/lifecycle-hooks' },
          { text: 'Middleware', link: '/middleware' },
        ],
      },
      {
        text: 'Self-hosting & Operations',
        items: [
          { text: 'Architecture', link: '/architecture' },
          { text: 'Deployment', link: '/deployment' },
          { text: 'Configuration', link: '/configuration' },
          { text: 'Security', link: '/security' },
          { text: 'TURN / STUN', link: '/turn' },
          { text: 'Storage', link: '/storage' },
          { text: 'Observability', link: '/observability' },
          { text: 'Webhooks', link: '/webhooks' },
          { text: 'Troubleshooting', link: '/troubleshooting' },
        ],
      },
    ],
    socialLinks: [{ icon: 'github', link: 'https://github.com/raylay-io/raylay' }],
    search: { provider: 'local' },
    footer: { message: 'Released under the MIT License.', copyright: '© 2025–2026 Raylay' },
    editLink: {
      pattern: 'https://github.com/raylay-io/raylay/edit/main/docs/:path',
      text: 'Edit this page on GitHub',
    },
  },
});
