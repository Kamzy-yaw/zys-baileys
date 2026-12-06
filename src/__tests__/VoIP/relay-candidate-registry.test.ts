import { parseTe2Candidate } from '../../VoIP/relay-candidate-parser.js'
import { PrivateCallRelayRegistry } from '../../VoIP/relay-candidate-registry.js'
import type { BinaryNode } from '../../WABinary'

const candidate = (ip: number, relayId: string) => {
	const result = parseTe2Candidate({
		tag: 'te2',
		attrs: { relay_id: relayId, token_id: 'opaque-reference', auth_token_id: 'opaque-auth-reference' },
		content: Uint8Array.from([192, 0, 2, ip, 0x0d, 0x96])
	} satisfies BinaryNode)
	if (!result.ok) throw new Error('test candidate should be valid')
	return result.candidate
}

describe('PrivateCallRelayRegistry', () => {
	it('isolates candidate state by call ID and call creator', () => {
		const registry = new PrivateCallRelayRegistry()
		const firstIdentity = { callId: 'private-a', callCreator: 'creator-a', peerJid: 'peer-a' }
		const secondIdentity = { callId: 'private-b', callCreator: 'creator-b', peerJid: 'peer-b' }

		expect(registry.record(firstIdentity, [candidate(1, '1')], [])?.changed).toBe(true)
		expect(registry.record(secondIdentity, [candidate(2, '2')], [])?.changed).toBe(true)

		expect(registry.get('private-a')).toMatchObject({
			identity: firstIdentity,
			candidates: [{ address: '192.0.2.1', relayId: 1 }]
		})
		expect(registry.get('private-b')).toMatchObject({
			identity: secondIdentity,
			candidates: [{ address: '192.0.2.2', relayId: 2 }]
		})
		expect(registry.register({ callId: 'private-a', callCreator: 'creator-b', peerJid: 'peer-b' })).toBe(false)
		expect(registry.get('private-a')?.candidates).toHaveLength(1)
	})

	it('deduplicates repeated candidates and parse errors', () => {
		const registry = new PrivateCallRelayRegistry()
		const identity = { callId: 'private-duplicate', callCreator: 'creator' }
		const candidateEntry = candidate(3, '3')
		const error = {
			relayIndex: 0,
			te2Index: 1,
			error: { code: 'invalid-port' as const, message: 'TE2 port must be between 1 and 65535.' }
		}

		expect(registry.record(identity, [candidateEntry], [error])?.changed).toBe(true)
		expect(registry.record(identity, [candidateEntry], [error])?.changed).toBe(false)
		expect(registry.record(identity, [candidate(4, '4')], [])?.candidates).toHaveLength(1)
		expect(registry.get(identity.callId)).toMatchObject({
			candidates: [candidateEntry, { address: '192.0.2.4', relayId: 4 }],
			errors: [error],
			lifecycleStatus: 'offered'
		})
	})

	it('tracks the accepted lifecycle status for a call', () => {
		const registry = new PrivateCallRelayRegistry()
		registry.register({ callId: 'private-accepted', callCreator: 'creator' })

		expect(registry.markAccepted('private-accepted')).toBe(true)
		expect(registry.get('private-accepted')?.lifecycleStatus).toBe('accepted')
	})

	it('clears candidate data on cleanup and reports the terminal reason', () => {
		const registry = new PrivateCallRelayRegistry()
		const identity = { callId: 'private-cleanup', callCreator: 'creator' }
		registry.record(identity, [candidate(4, '4')], [])

		expect(registry.cleanup(identity.callId, 'terminated')).toMatchObject({
			identity,
			candidates: [],
			errors: [],
			lifecycleStatus: 'cleaned',
			cleanupReason: 'terminated'
		})
		expect(registry.get(identity.callId)).toBeUndefined()
		expect(registry.size).toBe(0)
	})

	it('clears all per-call state and reports disconnect cleanup', () => {
		const registry = new PrivateCallRelayRegistry()
		registry.record({ callId: 'private-disconnect', callCreator: 'creator' }, [candidate(6, '6')], [])

		expect(registry.clear('disconnected')).toMatchObject([
			{
				identity: { callId: 'private-disconnect', callCreator: 'creator' },
				candidates: [],
				lifecycleStatus: 'cleaned',
				cleanupReason: 'disconnected'
			}
		])

		expect(registry.size).toBe(0)
		expect(registry.get('private-disconnect')).toBeUndefined()
	})

	it('does not retain raw credentials from unknown candidate attributes', () => {
		const registry = new PrivateCallRelayRegistry()
		const result = parseTe2Candidate({
			tag: 'te2',
			attrs: {
				relay_id: '5',
				token: 'not-for-storage',
				auth_token: 'not-for-storage',
				key: 'not-for-storage',
				hbh_key: 'not-for-storage'
			},
			content: Uint8Array.from([192, 0, 2, 5, 0x0d, 0x96])
		})
		if (!result.ok) throw new Error('test candidate should be valid')

		registry.record({ callId: 'private-redacted', callCreator: 'creator' }, [result.candidate], [])
		const stored = registry.get('private-redacted')?.candidates[0]
		expect(stored?.attributes).not.toHaveProperty('token')
		expect(stored?.attributes).not.toHaveProperty('auth_token')
		expect(stored?.attributes).not.toHaveProperty('key')
		expect(stored?.attributes).not.toHaveProperty('hbh_key')
	})
})
