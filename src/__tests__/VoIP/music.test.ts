import { isYouTubeUrl, resolveMusicSource } from '../../VoIP/music.js'

describe('VoIP music source resolution', () => {
	it('recognizes YouTube watch and short links', () => {
		expect(isYouTubeUrl('https://www.youtube.com/watch?v=abc')).toBe(true)
		expect(isYouTubeUrl('https://youtu.be/abc')).toBe(true)
		expect(isYouTubeUrl('https://example.com/audio.mp3')).toBe(false)
	})

	it('passes direct HTTP(S) audio URLs to FFmpeg unchanged', async () => {
		const source = 'https://cdn.example.com/audio.mp3'
		await expect(resolveMusicSource(source)).resolves.toBe(source)
	})

	it('rejects non-HTTP URL schemes', async () => {
		await expect(resolveMusicSource('file:///private/audio.mp3')).rejects.toThrow(
			'Only HTTP(S) URLs are supported'
		)
	})

	it('rejects empty requests', async () => {
		await expect(resolveMusicSource('   ')).rejects.toThrow('cannot be empty')
	})
})
