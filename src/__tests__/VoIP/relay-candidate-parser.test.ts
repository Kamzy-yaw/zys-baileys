import { parseTe2Candidate } from '../../VoIP/relay-candidate-parser.js'
import type { BinaryNode } from '../../WABinary'

const ipv4Node = (attrs: Record<string, string> = {}): BinaryNode => ({
	tag: 'te2',
	attrs,
	content: Uint8Array.from([192, 0, 2, 1, 0x0d, 0x96])
})

const ipv6Node = (attrs: Record<string, string> = {}): BinaryNode => ({
	tag: 'te2',
	attrs,
	content: Uint8Array.from([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0x0d, 0x96])
})

describe('parseTe2Candidate', () => {
	it('parses an IPv4 candidate and preserves relay metadata', () => {
		const result = parseTe2Candidate(
			ipv4Node({
				relay_id: '2',
				relay_name: 'synthetic-relay',
				token_id: '7',
				auth_token_id: '3',
				c2r_rtt: 'opaque-rtt-value',
				domain_name: 'relay.example.invalid',
				is_fna: 'opaque-fna-value'
			})
		)

		expect(result).toMatchObject({
			ok: true,
			candidate: {
				addressFamily: 'ipv4',
				address: '192.0.2.1',
				port: 3478,
				relayId: 2,
				relayName: 'synthetic-relay',
				tokenId: '7',
				authTokenId: '3',
				c2rRtt: 'opaque-rtt-value',
				domainName: 'relay.example.invalid',
				isFna: 'opaque-fna-value'
			}
		})
	})

	it('parses an IPv6 candidate', () => {
		const result = parseTe2Candidate(ipv6Node())
		expect(result).toMatchObject({
			ok: true,
			candidate: {
				addressFamily: 'ipv6',
				address: '2001:0db8:0000:0000:0000:0000:0000:0001',
				port: 3478
			}
		})
	})

	it('accepts missing optional attributes without inventing values', () => {
		const result = parseTe2Candidate(ipv4Node())
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(result.candidate.relayId).toBeUndefined()
		expect(result.candidate.tokenId).toBeUndefined()
		expect(result.candidate.authTokenId).toBeUndefined()
		expect(result.candidate.isFna).toBeUndefined()
	})

	it('preserves unknown attributes unchanged', () => {
		const node = ipv4Node({ relay_id: '1', vendor_extension: 'opaque-value' })
		const result = parseTe2Candidate(node)
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(result.candidate.attributes.vendor_extension).toBe('opaque-value')
		expect(result.candidate.attributes.relay_id).toBe('1')
	})

	it('rejects invalid binary lengths', () => {
		const result = parseTe2Candidate({ tag: 'te2', attrs: {}, content: new Uint8Array(7) })
		expect(result).toMatchObject({ ok: false, error: { code: 'invalid-address-length' } })
	})

	it('rejects port zero', () => {
		const result = parseTe2Candidate({
			tag: 'te2',
			attrs: {},
			content: Uint8Array.from([192, 0, 2, 1, 0, 0])
		})
		expect(result).toMatchObject({ ok: false, error: { code: 'invalid-port' } })
	})

	it('rejects invalid relay IDs rather than coercing them', () => {
		const result = parseTe2Candidate(ipv4Node({ relay_id: '2x' }))
		expect(result).toMatchObject({ ok: false, error: { code: 'invalid-relay-id' } })
	})

	it('allows a missing token reference', () => {
		const result = parseTe2Candidate(ipv4Node({ auth_token_id: '4' }))
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(result.candidate.tokenId).toBeUndefined()
	})

	it('allows a missing auth-token reference', () => {
		const result = parseTe2Candidate(ipv4Node({ token_id: '5' }))
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(result.candidate.authTokenId).toBeUndefined()
	})

	it('rejects empty binary content', () => {
		const result = parseTe2Candidate({ tag: 'te2', attrs: {}, content: new Uint8Array() })
		expect(result).toMatchObject({ ok: false, error: { code: 'empty-content' } })
	})

	it('parses multiple candidates independently', () => {
		const results = [parseTe2Candidate(ipv4Node()), parseTe2Candidate(ipv6Node())]
		expect(results.every(result => result.ok)).toBe(true)
	})

	it('does not mutate the source node or its binary content', () => {
		const node = ipv4Node({ relay_id: '1', vendor_extension: 'unchanged' })
		const originalAttrs = { ...node.attrs }
		const originalContent = Uint8Array.from(node.content as Uint8Array)

		parseTe2Candidate(node)

		expect(node.attrs).toEqual(originalAttrs)
		expect(node.content).toEqual(originalContent)
	})
})
