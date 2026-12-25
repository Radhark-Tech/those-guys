// Settings › Phone access: on/off, the relay, pairing a phone by QR code (and confirming its code), the paired phones.
import { useEffect, useState } from 'react'
import { useApp, set, toast } from '../state/store'
import { call, errText } from '../api'
import { dateLocale, t } from '../../shared/i18n'
import type { Prefs } from '../../shared/contracts'

const RELAY = /^$|^(https:\/\/[^\s/#?@]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)\/?$/

/** The pairing link as a QR code (uqr is loaded only here). */
function Qr({ text }: { text: string }) {
  const [svg, setSvg] = useState('')
  useEffect(() => {
    let on = true
    void import('uqr').then(({ renderSVG }) => on && setSvg(renderSVG(text, { ecc: 'M', border: 2 })))
    return () => void (on = false)
  }, [text])
  return <div className="phqr" role="img" aria-label={t('QR code to pair a phone')} dangerouslySetInnerHTML={{ __html: svg }} />
}

function Left({ until }: { until: number }) {
  const [, tick] = useState(0)
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(id)
  }, [])
  const s = Math.max(0, Math.round((until - Date.now()) / 1000))
  return <>{t('{time} left', { time: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` })}</>
}

export function PhoneSettings({ usePrefs, setPref }: { usePrefs: () => Prefs; setPref: (p: Partial<Prefs>) => unknown }) {
  const prefs = usePrefs()
  const st = useApp((s) => s.phone)
  const [relay, setRelay] = useState(prefs.phoneRelay ?? '')
  useEffect(() => void call('phone:state').then((phone) => set({ phone })).catch(() => {}), [])
  const act = (f: () => Promise<unknown>) => void f().catch((e) => toast(errText(e)))
  const on = !!prefs.phone
  const status = !on ? null : st?.status === 'online' ? t('Online') : st?.status === 'connecting' ? t('Connecting…') : st?.status === 'offline' ? t('Offline, trying again…') : st?.status === 'error' ? st.error ?? t('Error') : null
  const relayOk = RELAY.test(relay.trim())
  const saveRelay = () => relayOk && relay.trim() !== (prefs.phoneRelay ?? '') && setPref({ phoneRelay: relay.trim().replace(/\/$/, '') })
  const day = (ms: number) => new Date(ms).toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' })
  return (
    <>
      <p>{t('Follow and answer your chats, start new ones, and open files, meetings and tasks from your phone. Everything keeps running here.')}</p>
      <label className="tgl">
        <span>{t('Phone access')}<small>{t('Keeps this computer awake while on.')}</small></span>
        {status && <span className={`phst ${st?.status ?? ''}`}>{status}</span>}
        <input type="checkbox" role="switch" checked={on} onChange={(e) => setPref({ phone: e.target.checked })} />
      </label>
      <div className="tgl">
        <span>{t('Relay')}<small>{t("Forwards encrypted traffic it can't read. You can run your own.")}</small></span>
        <input className="onbin mono phrelay" value={relay} placeholder="https://relay.example.com" aria-label={t('Relay address')} aria-invalid={!relayOk}
          onChange={(e) => setRelay(e.target.value)} onBlur={saveRelay} onKeyDown={(e) => e.key === 'Enter' && saveRelay()} />
      </div>
      {on && st?.status === 'online' && (
        <div className="phpair">
          {st.link ? (
            <div className="phrow">
              <Qr text={st.link.url} />
              <div>
                <b>{t('Scan to pair')}</b>
                <small>{t("With the phone's camera. Works once.")} <Left until={st.link.until} /></small>
                <button className="btn ghost sm" style={{ marginLeft: -10 }} onClick={() => act(async () => (await navigator.clipboard.writeText(st.link!.url), toast(t('Copied'))))}>{t('Copy link')}</button>
              </div>
            </div>
          ) : (
            <div className="onbrow"><button className="btn" onClick={() => act(async () => set({ phone: await call('phone:pair') }))}>{t('Pair a phone')}</button></div>
          )}
          {st.pending && (
            <div className="phask" role="alert">
              <div><b>{t('{name} wants to pair', { name: st.pending.name })}</b><small>{t('Accept only if it shows this code.')}</small></div>
              <span className="phcode mono">{st.pending.code.replace(/(\d{3})(\d{3})/, '$1 $2')}</span>
              <button className="btn ghost" onClick={() => act(() => call('phone:confirm', st.pending!.reqId, false))}>{t('Refuse')}</button>
              <button className="btn go" onClick={() => act(() => call('phone:confirm', st.pending!.reqId, true))}>{t('Accept')}</button>
            </div>
          )}
        </div>
      )}
      {!!st?.devices.length && (
        <div className="phdevs">
          <small>{t('Paired phones')}</small>
          {st.devices.map((d) => (
            <div key={d.id} className="phdev">
              <span>{d.name}<small>{d.live ? t('connected now') : d.seen ? t('last seen {date}', { date: day(d.seen) }) : t('paired {date}', { date: day(d.added) })}</small></span>
              <button className="btn ghost sm" onClick={() => act(() => call('phone:forget', d.id))}>{t('Forget')}</button>
            </div>
          ))}
        </div>
      )}
      <p className="phnote">{t("A paired phone can prompt agents and approve what they run: that's running code on this computer as you. Forget a phone you lose. The relay serves the phone page; if you don't trust who runs it, run your own.")}</p>
    </>
  )
}
