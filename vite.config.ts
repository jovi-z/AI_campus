import { defineConfig } from 'vite'
import { eventStudioApi } from './scripts/dev-event-api.mjs'

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [eventStudioApi(), {
    name: 'campus-attribution',
    apply: 'build',
    async generateBundle() {
      for (const fileName of ['LICENSE', 'NOTICE']) {
        this.emitFile({ type: 'asset', fileName, source: await this.fs.readFile(fileName) })
      }
    },
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        return html.replace(/<(script|link)\b([^>]*?)\bcrossorigin(?=(?:\s|>|\/))(?!=)/g, '<$1$2crossorigin="use-credentials"')
      },
    },
  }],
  build: {
    license: { fileName: 'THIRD_PARTY_LICENSES.md' },
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'three-core', test: /three\.core\.js$/ },
            { name: 'three-webgl', test: /three\.module\.js$/ },
          ],
        },
      },
    },
  },
})
