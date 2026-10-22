import { Fragment, useEffect, useState, type ReactElement } from 'react'
import { create } from 'zustand'
import type { DockerDisk, DockerPrune, Listener, PortConflict, Ports } from '../../shared/types'
import { call, errText, isWin } from '../api'
import { closePop, confirmDlg, menuAt, popAt, useUi, type MenuItem } from '../ui'
import { acctColor, acctLogo, defaultModel, get, toast, useApp } from '../state/store'
import { addPane, chatWithDraft, send, showProject } from '../state/actions'
import { setPref, usePortSuggest } from './Onboarding'
import { t } from '../../shared/i18n'

/* The ports button beside the avatar, its popover, and the "port in use" prompt (main/ports.ts does the work). */

export const usePorts = create<{ ports: Ports; asks: PortConflict[]; stopping: Record<string, number>; sharing: Record<number, boolean> }>(() => ({
  ports: { list: [], tunnel: null, docker: false },
  asks: [],
  stopping: {}, // row → when the polite stop turns into a forced one (0: a container, which docker stops on its own)
  sharing: {},
}))

/** A row's key for stopping: its container, or its process. */
const keyOf = (l: Listener) => (l.docker ? `d:${l.docker.id}` : `p:${l.pid}`)
const listed = (key: string, list = usePorts.getState().ports.list) => list.some((l) => keyOf(l) === key)
const unstop = (key: string) => usePorts.setState((s) => ({ stopping: Object.fromEntries(Object.entries(s.stopping).filter(([k]) => k !== key)) }))
let loaded = false
export function loadPorts() {
  if (isWin || loaded) return
  loaded = true
  call('ports:list').then((ports) => usePorts.setState({ ports }))
  window.tg.on((ch, p) => {
    if (ch === 'ports:list') {
      const ports = p as Ports
      usePorts.setState((s) => ({ ports, stopping: Object.fromEntries(Object.entries(s.stopping).filter(([k]) => listed(k, ports.list))) }))
    }
    if (ch === 'ports:conflict') usePorts.setState((s) => ({ asks: [...s.asks.filter((a) => a.ptyId !== p.ptyId), p as PortConflict] }))
  })
}

const fail = (e: unknown) => toast(errText(e))
const force = (pid: number) => {
  call('ports:kill', pid, true).catch(fail)
  setTimeout(() => unstop(`p:${pid}`), 2000) // still there (another user's): stop spinning
}
/** Ask it to stop; 3s later, or on a second click, force it. A container: docker stop, which forces on its own. */
function stop(l: Listener) {
  const key = keyOf(l)
  if (l.docker) {
    usePorts.setState((s) => ({ stopping: { ...s.stopping, [key]: 0 } }))
    return void call('ports:dockerStop', l.docker.id).catch((e) => (unstop(key), fail(e)))
  }
  if (usePorts.getState().stopping[key]) return force(l.pid)
  call('ports:kill', l.pid).catch((e) => (unstop(key), fail(e)))
  usePorts.setState((s) => ({ stopping: { ...s.stopping, [key]: Date.now() + 3000 } }))
  setTimeout(() => usePorts.getState().stopping[key] && listed(key) && force(l.pid), 3000)
}

/* Docker cleanup: what each kind would free, from `docker system df`; the ones that delete what you can't get back ask first. */
async function prune(what: DockerPrune) {
  toast(t('Cleaning up Docker…'))
  try {
    toast(t('Docker freed {size}', { size: await call('ports:dockerPrune', what) }))
    void loadDisk()
  } catch (e) {
    fail(e)
  }
}
const ask = (title: string, body: string, yes: string, what: DockerPrune) => () => confirmDlg({ title, body, yes, onYes: () => void prune(what) })
// `docker system df` can take seconds: fetched when the popover opens (and after a cleanup), so the menu opens at once
let disk: DockerDisk | null = null
let diskAt: Element | null = null // the Clean up button whose menu waits for the sizes
const loadDisk = () =>
  call('ports:dockerDisk').then((d) => {
    disk = d
    if (diskAt && useUi.getState().menu) cleanupMenu(diskAt) // open already: fill in the sizes
  }, () => {})
function cleanupMenu(el: Element) {
  diskAt = el
  if (!disk) void loadDisk()
  const d = disk
  const size = (k: keyof DockerDisk) => (d ? d[k].reclaimable : '…')
  const item = (label: string, size: string | null, onClick: () => unknown, danger = false): MenuItem =>
    ({ label: <span className="po-mi">{label}{size && <small>{size}</small>}</span>, danger, disabled: size === '0B', onClick })
  const none = d && !d.images.total && !d.containers.total && !d.volumes.total && !d.cache.total
  menuAt(el, none ? [{ label: t('Docker isn’t running'), disabled: true }] : [
    { heading: t('Free up space') },
    item(t('Stopped containers'), size('containers'), () => prune('containers')),
    item(t('Dangling images'), null, () => prune('images')),
    item(t('All unused images'), size('images'), ask(t('Remove all unused images?'), t('Every image no container uses goes, so the next run pulls or builds it again.'), t('Remove images'), 'allImages')),
    item(t('Build cache'), size('cache'), () => prune('cache')),
    item(t('Unused networks'), null, () => prune('networks')),
    { sep: true },
    item(t('Unused volumes…'), size('volumes'), ask(t('Remove unused volumes?'), t('Volumes no container uses are deleted with their data, like a database a stopped project kept. This can’t be undone.'), t('Delete volumes'), 'volumes'), true),
    item(t('Everything unused…'), null, ask(t('Clean up everything unused?'), t('Removes stopped containers, unused networks, dangling images and the build cache. Volumes stay.'), t('Clean up'), 'system'), true),
  ])
}
async function share(port: number) {
  usePorts.setState((s) => ({ sharing: { ...s.sharing, [port]: true } }))
  try {
    navigator.clipboard.writeText(await call('ports:share', port))
    toast(t('Public URL copied'))
  } catch (e) {
    fail(e)
  } finally {
    usePorts.setState((s) => ({ sharing: { ...s.sharing, [port]: false } }))
  }
}
async function openFolder(port: number) {
  try {
    await showProject(await call('ports:openFolder', port))
  } catch (e) {
    fail(e)
  }
}

/** A new chat in the active project with the server list in its composer: pick an agent there and ask. */
async function discuss(list: Listener[]) {
  const pid = get().active
  if (!pid) return toast(t('Open a project first.'))
  closePop()
  const rows = list.map((l) => `- :${l.port} ${l.docker ? `container ${l.docker.name} (${l.docker.image}, → :${l.docker.target})` : l.process}${l.project ? `, ${l.project}` : ''}${l.dead ? ', left behind by a closed shell' : ''}${l.bind === 'lan' ? ', reachable on the network' : ''}${l.share ? `, shared at ${l.share}` : ''}`)
  await chatWithDraft(pid, `The servers listening on this computer right now:\n${rows.join('\n')}\n\n`)
}

/** The default model's agent mark: the chat Ask a chat opens. */
function AskMark() {
  useApp((s) => s.accounts)
  const m = defaultModel()
  return m ? <i className="po-mark" style={{ color: `var(${acctColor(m.accountId)})` }}>{acctLogo(m.accountId)}</i> : <Ic d="M21 12a8 8 0 0 1-11.8 7L4 20l1.1-4.6A8 8 0 1 1 21 12z" />
}

const up = (s: number) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`)
const Ic = ({ d }: { d: string }) => <svg viewBox="0 0 24 24" aria-hidden><path d={d} /></svg>
const OPEN = 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'
const GLOBE = 'M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18'
const SQUARE = 'M7.5 6h9A1.5 1.5 0 0 1 18 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 16.5v-9A1.5 1.5 0 0 1 7.5 6z'
const FOLDER = 'M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z'

function Row({ l, tunnel }: { l: Listener; tunnel: Ports['tunnel'] }) {
  const until = usePorts((s) => s.stopping[keyOf(l)])
  const sharing = usePorts((s) => s.sharing[l.port])
  const left = until ? Math.max(0, Math.ceil((until - Date.now()) / 1000)) : 0
  const name = l.docker?.name ?? l.project ?? l.process
  const sub = l.docker ? l.docker.image : l.project ? l.process : ''
  const cls = ['po-row', l.dead && 'dead', l.share && 'shared', until !== undefined && 'stopping', l.bind === 'lan' && 'lan', !l.projectId && !l.docker && !l.folder && 'sys'].filter(Boolean).join(' ')
  const det = [l.uptime ? t('up {time}', { time: up(l.uptime) }) : '', l.rss ? `${Math.round(l.rss / 1024)} MB` : '', l.docker ? `:${l.port} → :${l.docker.target}` : '', l.bind === 'lan' ? t('on your network') : t('this computer only'), l.folder && !l.projectId ? t('not open') : ''].filter(Boolean).join(' · ')
  return (
    <div className={cls}>
      <span className="n">{l.port}</span>
      <span className="who">{name}{sub && <i>{sub}</i>}</span>
      {until !== undefined ? (
        // the stop button stays, spinning; a click forces it
        <button className="po-stopping" disabled={!!l.docker} title={l.docker ? t('Stopping the container…') : t('Stopping… click to force it')} onClick={() => force(l.pid)}>
          <span className="spin" />{l.docker ? t('Stopping…') : t('Stopping {n}s', { n: left })}
        </button>
      ) : (
        <>
          <span className="st"><i className="d" />{sharing ? t('sharing…') : l.share ? t('shared') : l.dead ? t('dead') : l.bind === 'lan' ? 'LAN' : l.uptime ? up(l.uptime) : ''}</span>
          <span className="x">
            {l.folder && !l.projectId && <button className="po-ic" title={t('Open as project')} onClick={() => openFolder(l.port)}><Ic d={FOLDER} /></button>}
            {tunnel && !l.share && <button className="po-ic po-expose" title={t('A public URL for this port, through ngrok')} disabled={sharing} onClick={() => share(l.port)}>Ngrok</button>}
            <button className="po-ic" title={t('Open in browser')} onClick={() => window.open(`http://localhost:${l.port}`)}><Ic d={OPEN} /></button>
            {(l.docker || l.pid > 1) && <button className="po-ic stop" title={l.docker ? t('Stop container') : t('Stop · a second click forces it')} onClick={() => stop(l)}><Ic d={SQUARE} /></button>}
          </span>
        </>
      )}
      <div className="det">{det}</div>
      {l.share && (
        <div className="det url">
          <Ic d={GLOBE} /><b>{l.share}</b>
          <button className="cp" onClick={() => (navigator.clipboard.writeText(l.share!), toast(t('Public URL copied')))}>{t('Copy')}</button>
          <button className="cp" onClick={() => call('ports:unshare', l.port)}>{t('Stop sharing')}</button>
        </div>
      )}
    </div>
  )
}

function PortsPop() {
  const ports = usePorts((s) => s.ports)
  const suggest = usePortSuggest()
  const [q, setQ] = useState('')
  const [folded, setFolded] = useState<Record<string, boolean>>({ other: true }) // Other starts folded
  const [, redraw] = useState(0)
  useEffect(() => {
    call('ports:watch', true)
    if (usePorts.getState().ports.docker) void loadDisk()
    const i = setInterval(() => redraw((n) => n + 1), 500) // the stop countdowns
    return () => {
      call('ports:watch', false)
      clearInterval(i)
    }
  }, [])
  const f = q.trim().toLowerCase()
  const shown = ports.list.filter((l) => !f || [String(l.port), l.project, l.process, l.docker?.name].some((x) => x?.toLowerCase().includes(f)))
  const groups = [
    { key: 'projects', title: t('Projects'), rows: shown.filter((l) => !l.docker && l.projectId) },
    { key: 'docker', title: 'Docker', rows: shown.filter((l) => l.docker), always: ports.docker && !f },
    { key: 'other', title: t('Other'), rows: shown.filter((l) => !l.docker && !l.projectId) },
  ]
  const visible = groups.filter((g) => g.rows.length > 0 || g.always)
  const [details, setDetails] = useState(false) // every row's detail line (uptime, memory, reach), not just the hovered one's
  const open = (key: string) => !folded[key] || !!f // a filter shows its matches in folded groups too
  const dead = ports.list.filter((l) => l.dead).length
  return (
    <div className={details ? 'ports details' : 'ports'}>
      <div className="po-srch">
        <Ic d="M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14M20 20l-4-4" />
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('Filter by port, project or process')} aria-label={t('Filter ports')} />
        <span className="cnt">{shown.length}</span>
        <button className="po-fold" title={details ? t('Fold all') : t('Unfold all')} aria-label={details ? t('Fold all') : t('Unfold all')} aria-pressed={details} onClick={() => { setDetails(!details); if (!details) setFolded({}) }}>
          <Ic d={details ? 'M7 15l5-5 5 5M7 9l5-5 5 5' : 'M7 9l5 5 5-5M7 15l5 5 5-5'} />
        </button>
      </div>
      <div className="po-list">
        {visible.map((g) => (
          <Fragment key={g.key}>
            <div className="po-grp">
              <button className="po-tog" onClick={() => setFolded((s) => ({ ...s, [g.key]: !s[g.key] }))} aria-expanded={open(g.key)}>
                <Ic d={open(g.key) ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} />{g.title}<span>{g.rows.length}</span>
              </button>
              {g.key === 'docker' && g.rows.length > 1 && <button className="po-clean po-stopall" title={t('Stop every container listed here')} onClick={() => [...new Map(g.rows.map((l) => [l.docker!.id, l])).values()].forEach(stop)}><Ic d="M7 7h10v10H7z" />{t('Stop all')}</button>}
              {g.key === 'docker' && ports.docker && <button className="po-clean" title={t('Remove what Docker keeps but no longer uses')} onClick={(e) => cleanupMenu(e.currentTarget)}>{t('Clean up')}<Ic d="M6 9l6 6 6-6" /></button>}
            </div>
            {open(g.key) && g.rows.map((l) => <Row key={`${l.pid}:${l.port}`} l={l} tunnel={ports.tunnel} />)}
          </Fragment>
        ))}
        {!shown.length && <div className="po-empty">{f ? t('No port matches.') : t('Nothing is listening.')}</div>}
      </div>
      <div className="po-ft">
        <label className="po-tgl" title={t('When a shell pane fails because its port is taken, offer to run the same command on a free one. Files are never changed.')}>
          <input type="checkbox" role="switch" checked={suggest} onChange={(e) => setPref({ portSuggest: e.target.checked })} />
          {t('Automatically suggest a free port')}
        </label>
        <button className="po-lnk" disabled={!ports.list.length} title={t('Open a chat with this list, to ask an agent about it')} onClick={() => discuss(ports.list)}>
          <AskMark />{t('Ask a chat')}
        </button>
        <button className="po-lnk" disabled={!dead} title={t('Stop the servers left behind by shells that are gone')} onClick={() => call('ports:cleanDead').catch(fail)}>
          {t('Clean dead')}{dead > 0 && <span>{dead}</span>}
        </button>
      </div>
    </div>
  )
}

const BEAT = 'M2 12h4l2-4 3 9 3-13 2 8h6'
let wasOpen = false
export function PortsButton() {
  const dead = usePorts((s) => s.ports.list.filter((l) => l.dead).length)
  // servers of your own (a project's or a container) are running: the line beats
  const live = usePorts((s) => s.ports.list.filter((l) => (l.projectId || l.docker) && !l.dead).length)
  if (isWin) return null
  return (
    <button className={live ? 'portsbtn live' : 'portsbtn'} title={live ? t('Ports in use · {n} live', { n: live }) : t('Ports in use')} aria-label={t('Ports in use')}
      onMouseDownCapture={() => (wasOpen = (useUi.getState().pop?.node as ReactElement | undefined)?.type === PortsPop)} // a click on the button again closes it (the outside click already did)
      onClick={(e) => !wasOpen && popAt(e.currentTarget, <PortsPop />)}>
      <svg viewBox="0 0 24 24" aria-hidden><path className="base" d={BEAT} /><path className="trace" d={BEAT} pathLength={100} /></svg>
      {dead > 0 && <span className="n" title={t('Left behind by closed shells')}>{dead}</span>}
    </button>
  )
}

/** "Port 8080 is already in use": run the same command on a free one, stop what holds it, or leave it. */
export function PortAsk() {
  const a = usePorts((s) => s.asks.at(-1))
  const [busy, setBusy] = useState(false)
  if (!a) return null
  const done = () => usePorts.setState((s) => ({ asks: s.asks.filter((x) => x !== a) }))
  const act = (f: () => Promise<unknown>) => async () => {
    setBusy(true)
    try {
      await f()
      done()
    } catch (e) {
      fail(e)
    } finally {
      setBusy(false)
    }
  }
  const holder = a.holder && (a.holder.project ?? a.holder.process)
  const askChat = async () => {
    const sid = Object.values(get().ws[a.projectId]?.panes ?? {}).find((p) => p.ptyId === a.ptyId)?.sid
    const pane = await addPane(a.projectId, 'chat', { nextTo: sid })
    if (!pane?.chatId) return
    send(pane.chatId, [
      `My dev server fails because port ${a.port} is already in use${a.holder ? ` (by ${holder}, ${a.holder.process})` : ''}.`,
      a.original ? `The command was \`${a.original}\`.` : '',
      a.to ? `Port ${a.to} is free.` : '',
      'Get it running on a free port. Ask me before changing any file that would be committed.',
    ].filter(Boolean).join(' '))
  }
  return (
    <div className="portask" role="alertdialog" aria-label={t('Port {port} is already in use', { port: a.port })}>
      <div className="pk-th">
        <svg viewBox="0 0 24 24" aria-hidden><path d="M12 3l9.5 17h-19zM12 10v4M12 17h.01" /></svg>
        <b>{t('Port {port} is already in use', { port: a.port })}</b>
      </div>
      <p>
        {holder && (a.holder!.project ? t('{project} has it ({process}).', { project: a.holder!.project, process: a.holder!.process }) : t('{process} has it.', { process: a.holder!.process }))}{' '}
        {a.again ? t('Moving it didn’t help: the port is probably set in its code.') : a.cmd ? t('Run {project} on {to} instead?', { project: a.project, to: a.to }) : a.original ? t('Its port can’t be changed from the command line.') : t('The command that failed isn’t known, so it can’t be rerun.')}
      </p>
      {a.cmd && <div className="pk-cmd">{a.cmd}</div>}
      <div className="pk-acts">
        {a.cmd && <button className="btn go" disabled={busy} autoFocus onClick={act(() => call('ports:rerun', a.ptyId, a.cmd!, a.port, a.to))}>{t('Run on {to}', { to: a.to })}</button>}
        {a.holder && (a.holder.docker || a.holder.pid > 1) && (
          <button className="btn" disabled={busy} onClick={act(() => call('ports:takeover', a.ptyId, a.port, a.original ?? undefined))}>{t('Stop {name}', { name: holder! })}</button>
        )}
        {!a.cmd && <button className="btn" disabled={busy} onClick={act(askChat)}>{t('Ask in a chat')}</button>}
        <span className="sp" />
        <button className="btn ghost" onClick={done}>{t('Not now')}</button>
      </div>
      {a.cmd && <div className="pk-note">{t('Just this run, files untouched. Next time it tries {port} again.', { port: a.port })}</div>}
    </div>
  )
}
