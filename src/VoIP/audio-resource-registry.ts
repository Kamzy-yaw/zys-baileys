import type { VoipAudioCallResources } from './types.js'

export class VoipAudioCleanupError extends Error {
	constructor(readonly failures: unknown[]) {
		super('One or more per-call audio resources failed to close')
		this.name = 'VoipAudioCleanupError'
	}
}

/** Per-call audio resource ownership without implementing any audio device or codec. */
export class VoipAudioResourceRegistry {
	private readonly resources = new Map<string, VoipAudioCallResources>()

	get size(): number {
		return this.resources.size
	}

	register(resource: VoipAudioCallResources): void {
		const callId = resource.callId.trim()
		if (!callId) throw new TypeError('Audio resources require a call ID')
		if (this.resources.has(callId)) throw new Error(`Audio resources already exist for call ${callId}`)
		this.resources.set(callId, resource)
	}

	async close(callId: string): Promise<boolean> {
		const resource = this.resources.get(callId)
		if (!resource) return false
		this.resources.delete(callId)
		await resource.close()
		return true
	}

	async closeAll(): Promise<void> {
		const results = await Promise.allSettled([...this.resources.keys()].map(callId => this.close(callId)))
		const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
		if (failures.length) throw new VoipAudioCleanupError(failures)
	}
}
