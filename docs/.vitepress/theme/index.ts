import { h } from 'vue'
import DefaultTheme from 'vitepress/theme'
import HeroCodePreview from './HeroCodePreview.vue'
import HomeSections from './HomeSections.vue'
import RaylayDiagram from './RaylayDiagram.vue'
import './brand.css'

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      'home-hero-image': () => h(HeroCodePreview),
    })
  },
  enhanceApp({ app }: { app: { component: (name: string, comp: unknown) => void } }) {
    app.component('RaylayDiagram', RaylayDiagram)
    app.component('HomeSections', HomeSections)
  },
}
