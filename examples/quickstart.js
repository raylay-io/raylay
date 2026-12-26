import { RaylayClient } from '@raylay-io/client'

const response = await fetch('http://127.0.0.1:3801/create-room', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ mode: 'broadcast', relayEnabled: true }),
  signal: AbortSignal.timeout(5000),
})
if (!response.ok) {
  throw new Error(`Room creation failed (HTTP ${response.status})`)
}

const { hostToken, accessToken } = await response.json()
const url = 'ws://127.0.0.1:3802'
const host = new RaylayClient({ url, token: hostToken, peerId: 'participant-a' })
const guest = new RaylayClient({ url, token: accessToken, peerId: 'participant-b' })

// Late joiners receive the latest room state automatically.
host.on('connected', () => host.setRoomState({ slide: 3 }))
guest.on('room:state', ({ state }) => {
  if (state.slide !== undefined) {
    guest.relay('host', { slide: state.slide })
  }
})

const timeout = setTimeout(() => finish('No reply from the guest within 5 seconds'), 5000)

function finish(error) {
  clearTimeout(timeout)
  guest.destroy()
  host.destroy()
  if (error) {
    console.error(error)
    process.exitCode = 1
  }
}

host.on('error', ({ reason }) => finish(reason))
guest.on('error', ({ reason }) => finish(reason))
host.on('relay', ({ from, payload }) => {
  console.log(`${from} saw slide ${payload.slide}`)
  finish()
})

host.connect()
guest.connect()
