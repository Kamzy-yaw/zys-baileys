import { createVoipSocketAdapter } from './socket-adapter.js'

import type {
	VoipClientLifecycle,
	VoipClientOptions
} from './index.js'

import type { BinaryNode } from '../WABinary'
import type { WACallEvent } from '../Types/Call'

export function createVoipClient(
    rawSocket: unknown,
    options: VoipClientOptions = {}
): VoipClientLifecycle {
    const socket = createVoipSocketAdapter(rawSocket)
    let connected = false

    const handleCallUpdates = (calls: WACallEvent[]) => {
        if (!connected) return

        for (const call of calls) {
            if (!call.isGroup || !call.groupJid) continue

            options.logger?.('Group call event received', {
                id: call.id,
                groupJid: call.groupJid,
                from: call.from,
                status: call.status,
                isVideo: call.isVideo
            })

            switch (call.status) {
                case 'offer':
                    options.logger?.('Group call offer detected', call)
                    break

                case 'accept':
                    options.logger?.('Group call accepted', call)
                    break

                case 'reject':
                case 'terminate':
                case 'timeout':
                    options.logger?.('Group call ended or rejected', call)
                    break
            }
        }
    }

    const handleRawCall = (node: BinaryNode) => {
        if (!connected) return

        options.logger?.('Raw WhatsApp call signaling received', node)
    }

    return {
    async connect() {
        if (connected) return

        socket.ev.on('call', handleCallUpdates)
        socket.ev.on('call.raw', handleRawCall)
        connected = true

        options.logger?.('VoIP client connected to existing Baileys socket')
    },

    async disconnect() {
        if (!connected) return

        socket.ev.off('call', handleCallUpdates)
        socket.ev.off('call.raw', handleRawCall)
        connected = false

        options.logger?.('VoIP client disconnected')
    }
}
}