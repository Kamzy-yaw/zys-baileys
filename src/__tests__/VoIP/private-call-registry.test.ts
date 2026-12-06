import { PrivateCallRegistry } from '../../VoIP/private-call-registry.js'

describe('PrivateCallRegistry (mock-only lifecycle)', () => {
	it('tracks independent calls with peer and metadata context', () => {
		const registry = new PrivateCallRegistry()
		const first = registry.register({
			callId: 'private-1', peerJid: '101@s.whatsapp.net', direction: 'incoming',
			initialState: 'invite_received', metadata: { source: 'fixture' }
		})
		registry.register({
			callId: 'private-2', peerJid: '202@lid', direction: 'outgoing', initialState: 'calling'
		})

		expect(first).toMatchObject({ callId: 'private-1', peerJid: '101@s.whatsapp.net', metadata: { source: 'fixture' } })
		expect(registry.size).toBe(2)
		expect(registry.get('private-2')?.peerJid).toBe('202@lid')
		registry.dispose()
	})

	it('rejects duplicate IDs and peer-mismatched events without changing another call', () => {
		const registry = new PrivateCallRegistry()
		registry.register({ callId: 'private-1', peerJid: '101@s.whatsapp.net', direction: 'incoming', initialState: 'invite_received' })
		registry.register({ callId: 'private-2', peerJid: '202@s.whatsapp.net', direction: 'incoming', initialState: 'invite_received' })

		expect(() => registry.register({ callId: 'private-1', peerJid: 'x@lid', direction: 'incoming', initialState: 'invite_received' })).toThrow(/already registered/)
		expect(registry.transition('private-1', 'active', 'wrong@lid')).toBe(false)
		expect(registry.transition('private-1', 'active', '101@s.whatsapp.net')).toBe(true)
		expect(registry.get('private-2')?.state).toBe('invite_received')
		registry.dispose()
	})

	it('does not timeout an active call', async () => {
		const cleaned: string[] = []
		const timedOut: string[] = []

		const registry = new PrivateCallRegistry({
			onCleanup: record => cleaned.push(record.callId),
			onTimeout: record => timedOut.push(record.callId)
		})

		registry.register({
			callId: 'active-call',
			peerJid: '101@s.whatsapp.net',
			direction: 'outgoing',
			initialState: 'calling',
			timeoutMs: 100
		})

		expect(registry.transition('active-call', 'active')).toBe(true)

		await new Promise(resolve => setTimeout(resolve, 150))

		expect(registry.get('active-call')?.state).toBe('active')
		expect(timedOut).toEqual([])
		expect(cleaned).toEqual([])

		registry.dispose()
	})

	it('rejects invalid transitions and cleans up duplicate termination once', () => {
		const cleaned: string[] = []
		const registry = new PrivateCallRegistry({ onCleanup: record => cleaned.push(record.callId) })
		registry.register({ callId: 'private-1', peerJid: '101@s.whatsapp.net', direction: 'outgoing', initialState: 'calling' })

		expect(registry.transition('private-1', 'invite_received')).toBe(true)
		expect(registry.transition('private-1', 'calling')).toBe(false)
		expect(registry.finish('private-1', 'ended')).toBe(true)
		expect(registry.finish('private-1', 'ended')).toBe(false)
		expect(cleaned).toEqual(['private-1'])
		expect(registry.size).toBe(0)
	})

	it('cleans up internal state even when observer callbacks throw', () => {
		const cleaned: string[] = []
		const registry = new PrivateCallRegistry({
			onState: () => { throw new Error('observer failure') },
			onCleanup: record => cleaned.push(record.callId)
		})
		registry.register({ callId: 'private-1', peerJid: '101@s.whatsapp.net', direction: 'incoming', initialState: 'invite_received' })

		expect(registry.finish('private-1', 'failed')).toBe(true)
		expect(registry.size).toBe(0)
		expect(cleaned).toEqual(['private-1'])
	})

	it('times out only the call whose timer expires', async () => {
		const cleaned: string[] = []
		const registry = new PrivateCallRegistry({ onCleanup: record => cleaned.push(record.callId) })
		registry.register({ callId: 'short', peerJid: '101@s.whatsapp.net', direction: 'incoming', initialState: 'invite_received', timeoutMs: 10 })
		registry.register({ callId: 'long', peerJid: '202@s.whatsapp.net', direction: 'incoming', initialState: 'invite_received', timeoutMs: 1_000 })

		await new Promise(resolve => setTimeout(resolve, 30))
		expect(cleaned).toEqual(['short'])
		expect(registry.get('long')).toMatchObject({ state: 'invite_received', peerJid: '202@s.whatsapp.net' })
		registry.dispose()
	})
})
