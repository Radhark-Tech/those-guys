import { it, expect } from 'vitest'
import { remote } from './html'

it('tells an image on the web from the app’s own, however its address is written', () => {
  for (const s of ['https://evil.com/?d=1', '//evil.com/x', 'https:evil.com/x', 'http:evil.com/x', '/\\evil.com/x', '\\\\evil.com/x', ' \thttps://evil.com', '/\t/evil.com/x', 'https://githubusercontent.com.evil.com/x', 'https://github.com@evil.com/x'])
    expect(remote(s), s).toMatch(/^https?:\/\/([^/]*@)?(githubusercontent\.com\.)?evil\.com\//)
  for (const s of ['a.png', '/a.png', 'data:image/png;base64,AA', 'blob:x', 'https://github.com/user-attachments/assets/1', 'https://private-user-images.githubusercontent.com/1', 'tg-asset://localhost/a'])
    expect(remote(s), s).toBeUndefined()
})
