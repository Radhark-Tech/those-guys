import DOMPurify from 'dompurify'

// GitHub's own hosts: whoever wrote the text can't read what is asked of them.
const SAFE = /^(github\.com|([\w-]+\.)*githubusercontent\.com)$/i
/** The address on the web an image would be loaded from, if it isn't the app's own or GitHub's. Tried from both http and
 * https pages: `//host`, `https:host` and `/\\host` are other sites too, depending on the page they're read from. */
export function remote(src: string): string | undefined {
  for (const base of ['http://x/', 'https://x/']) {
    if (!URL.canParse(src, base)) return 'about:blank'
    const u = new URL(src, base)
    if (/^(https?|ftp):$/.test(u.protocol) && !/^(x|tg-asset\.localhost)$/.test(u.hostname) && !SAFE.test(u.hostname)) return u.href
  }
}

let own: ReturnType<typeof DOMPurify> | undefined
function purify() {
  if (own) return own
  own = DOMPurify(window)
  own.addHook('afterSanitizeAttributes', (n) => {
    // the app's own classes would lay it over the app; a code block's language is all markdown needs
    const lang = [...n.classList].filter((c) => /^language-[\w+#.-]+$/.test(c)).join(' ')
    if (lang) n.setAttribute('class', lang)
    else n.removeAttribute('class')
    for (const a of ['srcset', 'poster', 'background', 'data-remote', ...(n.tagName === 'IMG' ? [] : ['src'])]) n.removeAttribute(a)
    const src = n.getAttribute('src')
    const web = n.tagName === 'IMG' && src && remote(src)
    if (web) (n.removeAttribute('src'), n.setAttribute('data-remote', web))
  })
  return own
}
/**
 * HTML made from someone else's markdown (an agent's, a pull request's, a file's), safe to put in the page. Besides
 * scripts, it can't bring styles or the app's classes (they'd restyle or cover the app), nor load an image from the web by
 * itself: an image's address can carry what an agent just read to whoever asked for it, so it becomes a link to click
 * (`web`: it loads, for a file you open yourself).
 */
export function sanitize(html: string, web = false): string {
  const box = document.createElement('template') // inert: nothing in it loads
  box.innerHTML = purify().sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select'], FORBID_ATTR: ['style'] })
  for (const img of box.content.querySelectorAll('img[data-remote]')) {
    if (web) {
      img.setAttribute('src', img.getAttribute('data-remote')!)
      img.removeAttribute('data-remote')
      continue
    }
    const a = document.createElement('a')
    a.href = img.getAttribute('data-remote')!
    a.target = '_blank'
    a.rel = 'noreferrer'
    a.textContent = img.getAttribute('alt')?.trim() || a.href
    img.replaceWith(a)
  }
  return box.innerHTML
}
