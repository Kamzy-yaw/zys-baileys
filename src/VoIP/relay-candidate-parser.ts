import type { BinaryNode } from '../WABinary'

export interface Te2RelayCandidate {
	readonly addressFamily: 'ipv4' | 'ipv6'
	readonly address: string
	readonly port: number
	readonly relayId?: number
	readonly relayName?: string
	readonly tokenId?: string
	readonly authTokenId?: string
	readonly c2rRtt?: string
	readonly domainName?: string
	readonly isFna?: string
	readonly attributes: Readonly<Record<string, string>>
}

export type Te2CandidateParseErrorCode =
	| 'wrong-tag'
	| 'missing-content'
	| 'invalid-content-type'
	| 'empty-content'
	| 'invalid-address-length'
	| 'invalid-port'
	| 'invalid-relay-id'
	| 'parse-failed'

export interface Te2CandidateParseError {
	readonly code: Te2CandidateParseErrorCode
	readonly message: string
}

export interface PrivateCallRelayCandidatesEvent {
	readonly callId: string
	readonly callCreator: string
	readonly peerJid?: string
	readonly candidates: readonly Te2RelayCandidate[]
	readonly errors: readonly {
		readonly relayIndex: number
		readonly te2Index: number
		readonly error: Te2CandidateParseError
	}[]
}

export type Te2CandidateParseResult =
	| { readonly ok: true; readonly candidate: Te2RelayCandidate }
	| { readonly ok: false; readonly error: Te2CandidateParseError }

const failure = (code: Te2CandidateParseErrorCode, message: string): Te2CandidateParseResult => ({
	ok: false,
	error: { code, message }
})

const readRelayId = (attrs: Readonly<Record<string, string>>): { ok: true; value?: number } | { ok: false } => {
	const rawRelayId = attrs.relay_id
	if (rawRelayId === undefined) return { ok: true }
	if (!/^\d+$/.test(rawRelayId)) return { ok: false }
	const relayId = Number(rawRelayId)
	if (!Number.isSafeInteger(relayId)) return { ok: false }
	return { ok: true, value: relayId }
}

const formatIPv6 = (address: Uint8Array) =>
	Array.from({ length: 8 }, (_, index) => {
		const offset = index * 2
		return ((address[offset]! << 8) | address[offset + 1]!).toString(16).padStart(4, '0')
	}).join(':')

/**
 * Parses the runtime-observed TE2 layout: address bytes followed by a 2-byte
 * big-endian port. This layout is observed evidence, not a protocol guarantee.
 */
export const parseTe2Candidate = (node: BinaryNode): Te2CandidateParseResult => {
	if (node.tag !== 'te2') return failure('wrong-tag', 'Expected a te2 BinaryNode.')
	if (node.content === undefined) return failure('missing-content', 'TE2 node has no binary content.')
	if (!(node.content instanceof Uint8Array)) {
		return failure('invalid-content-type', 'TE2 content must be binary.')
	}

	if (node.content.byteLength === 0) return failure('empty-content', 'TE2 content is empty.')
	if (node.content.byteLength !== 6 && node.content.byteLength !== 18) {
		return failure('invalid-address-length', 'TE2 content must contain 6 IPv4 or 18 IPv6 bytes.')
	}

	const bytes = node.content
	const addressLength = bytes.byteLength - 2
	const port = (bytes[addressLength]! << 8) | bytes[addressLength + 1]!
	if (port < 1 || port > 65535) {
		return failure('invalid-port', 'TE2 port must be between 1 and 65535.')
	}

	const relayId = readRelayId(node.attrs)
	if (!relayId.ok) return failure('invalid-relay-id', 'TE2 relay_id must be a non-negative safe integer.')

	const attributes = Object.freeze({ ...node.attrs })
	const addressBytes = bytes.subarray(0, addressLength)
	const candidate: Te2RelayCandidate = Object.freeze({
		addressFamily: bytes.byteLength === 6 ? 'ipv4' : 'ipv6',
		address: bytes.byteLength === 6 ? Array.from(addressBytes).join('.') : formatIPv6(addressBytes),
		port,
		...(relayId.value === undefined ? {} : { relayId: relayId.value }),
		...(attributes.relay_name === undefined ? {} : { relayName: attributes.relay_name }),
		...(attributes.token_id === undefined ? {} : { tokenId: attributes.token_id }),
		...(attributes.auth_token_id === undefined ? {} : { authTokenId: attributes.auth_token_id }),
		...(attributes.c2r_rtt === undefined ? {} : { c2rRtt: attributes.c2r_rtt }),
		...(attributes.domain_name === undefined ? {} : { domainName: attributes.domain_name }),
		...(attributes.is_fna === undefined ? {} : { isFna: attributes.is_fna }),
		attributes
	})
	return { ok: true, candidate }
}
