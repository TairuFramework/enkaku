import { contextBridge, type IpcRendererEvent, ipcRenderer } from 'electron'

import type { MessageFunc } from './types.js'

let created = 0

async function createProcess<R, W>(
  name: string,
  onMessage: MessageFunc<R>,
): Promise<MessageFunc<W>> {
  const port = await new Promise<MessagePort>((resolve, reject) => {
    const channel = `enkaku:process/${name}/port`
    const id = `${performance.timeOrigin}-${++created}`
    function onAnswer(event: IpcRendererEvent, answer?: { id?: string } | null) {
      if (answer?.id != null && answer.id !== id) return
      ipcRenderer.removeListener(channel, onAnswer)
      const port = event.ports[0]
      if (port == null) {
        reject(new Error(`No port received for process: ${name}`))
      } else {
        resolve(port)
      }
    }
    ipcRenderer.on(channel, onAnswer)
    ipcRenderer.send(`enkaku:process/${name}/create`, id)
  })

  port.addEventListener('message', (msg) => {
    onMessage(msg.data)
  })
  port.start()

  return (message: W) => {
    port.postMessage(message)
  }
}

contextBridge.exposeInMainWorld('Enkaku', { createProcess })
