import { copyFileSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { napiBindingPath } from '@kokuin/crypto-napi'
import { defineConfig, type Plugin } from 'vite'

const copyCryptoNapiBinary: Plugin = {
  name: 'copy-crypto-napi-binary',
  writeBundle({ dir }) {
    if (dir == null) throw new Error('Expected a build output directory')
    const source = napiBindingPath()
    const targetDir = join(dir, '..', 'native')
    mkdirSync(targetDir, { recursive: true })
    copyFileSync(source, join(targetDir, basename(source)))
  },
}

export default defineConfig({
  define: { 'import.meta.url': "require('node:url').pathToFileURL(__filename).href" },
  plugins: [copyCryptoNapiBinary],
})
