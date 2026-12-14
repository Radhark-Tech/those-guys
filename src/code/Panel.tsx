import { memo, useEffect, useState } from 'react'
import { call, kbd } from '../api'
import { menuAt } from '../ui'
import { usePorts } from '../chrome/Ports'
import { monaco } from './vscode'
import { upd, rel, type ProjectCode } from './codeStore'
import { Problems } from './Problems'
import { Terminals, newTerm, splitTerm, killTerm, scriptItems } from './Terminals'
import { useLspLog } from './lsp'
import { peekTerm } from '../panes/terms'
import { Ci, Ib } from './Ci'
import { t } from '../../shared/i18n'

/** The bottom panel, like VS Code's: Problems, Output, Terminal and Ports, each with its toolbar, plus maximize and hide. */
function PanelView({ pid, c, problems }: { pid: string; c: ProjectCode; problems: monaco.editor.IMarker[] }) {
  const [q, setQ] = useState('')
  const [errsOnly, setErrsOnly] = useState(false)
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const lines = useLspLog((s) => s.lines)
  const ports = usePorts((s) => s.ports.list).filter((l) => l.projectId === pid)
  useEffect(() => { if (c.panel === 'ports') void call('ports:watch', true) }, [c.panel]) // it lapses on its own
  const f = q.trim().toLowerCase()
  const shown = problems.filter((m) => (!errsOnly || m.severity === monaco.MarkerSeverity.Error) && (!f || [m.message, rel(pid, m.resource.fsPath), m.source].some((x) => x?.toLowerCase().includes(f))))
  const show = (panel: ProjectCode['panel']) => upd(pid, (p) => ({ ...p, panel }))
  const tabs: [ProjectCode['panel'], string, number?][] = [['problems', t('Problems'), problems.length], ['output', t('Output')], ['term', t('Terminal')], ['ports', t('Ports'), ports.length]]
  const newMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
    const el = e.currentTarget
    menuAt(el, [
      { label: t('New terminal'), onClick: () => newTerm(pid) },
      { label: t('Split terminal'), kbd: kbd('⌘\\'), onClick: () => splitTerm(pid) },
      { sep: true },
      { label: t('Run script…'), onClick: async () => menuAt(el, await scriptItems(pid)) }, // the menu only opens arrays returned in sync
    ])
  }
  return (
    <div className="cpanel">
      <div className="cptb">
        {tabs.map(([k, label, n]) => (
          <button key={k} className="cpt" aria-selected={c.panel === k} onClick={() => show(k)}>{label}{!!n && <span className="cnt">{n}</span>}</button>
        ))}
        <span className="grow" />
        {c.panel === 'term' && <>
          <span className="dd">
            <Ib icon="add" title={t('New terminal')} onClick={() => newTerm(pid)} />
            <Ib icon="chevron-down" title={t('More terminals…')} onClick={newMenu} />
          </span>
          <Ib icon="split-horizontal" title={kbd(t('Split terminal ⌘\\'))} onClick={() => splitTerm(pid)} />
          <Ib icon="play" title={t('Run a package.json script')} onClick={async (e) => { const el = e.currentTarget; menuAt(el, await scriptItems(pid)) }} />
          <Ib icon="trash" title={t('Kill terminal')} onClick={() => killTerm(pid)} />
          <Ib icon="ellipsis" title={t('More actions…')} onClick={(e) => menuAt(e.currentTarget, [
            { label: t('Clear terminal'), onClick: () => c.termAt && peekTerm(c.termAt)?.term.clear() },
            { label: t('Kill all terminals'), onClick: () => (c.terms ?? []).flat().forEach((x) => killTerm(pid, x.id)) },
          ])} />
        </>}
        {c.panel === 'problems' && <>
          <label className="pfilter"><Ci name="filter" /><input value={q} placeholder={t('Filter (text or path)')} spellCheck={false} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setQ('')} /></label>
          <Ib icon="error" title={t('Show errors only')} on={errsOnly} onClick={() => setErrsOnly(!errsOnly)} />
          <Ib icon="collapse-all" title={t('Collapse all')} onClick={() => setFolded(Object.fromEntries(problems.map((m) => [m.resource.fsPath, true])))} />
        </>}
        {c.panel === 'output' && <Ib icon="clear-all" title={t('Clear output')} onClick={() => useLspLog.setState({ lines: [] })} />}
        <span className="vsep" />
        <Ib icon={c.panelMax ? 'chevron-down' : 'chevron-up'} title={c.panelMax ? t('Restore panel size') : t('Maximize panel')} onClick={() => upd(pid, (p) => ({ ...p, panelMax: !p.panelMax }))} />
        <Ib icon="close" title={kbd(t('Hide panel ⌘J'), 'panel')} onClick={() => upd(pid, (p) => ({ ...p, termOpen: false }))} />
      </div>
      <div className="cpbody" hidden={c.panel !== 'term'}><Terminals pid={pid} c={c} /></div>
      {c.panel === 'problems' && <Problems pid={pid} list={shown} empty={problems.length ? t('No problems match the filter') : t('No problems in the workspace')} folded={folded} fold={(p) => setFolded((s) => ({ ...s, [p]: !s[p] }))} />}
      {c.panel === 'output' && <pre className="pout">{lines.length ? lines.join('\n') : t('Language servers log here when they start or stop.')}</pre>}
      {c.panel === 'ports' && (
        <div className="pports">
          {ports.length ? ports.map((l) => (
            <div key={`${l.port}:${l.pid}`} className="pport">
              <span className="n">{l.port}</span><span className="who">{l.process}</span><span className="addr">{l.bind === 'lan' ? '0.0.0.0' : '127.0.0.1'}</span>
              <button className="lnk" onClick={() => window.open(`http://localhost:${l.port}`)}><Ci name="link-external" />{t('Open in browser')}</button>
            </div>
          )) : <div className="pempty">{t('Nothing in this project is listening on a port.')}</div>}
        </div>
      )}
    </div>
  )
}
// memo: the editor reports its cursor on every keystroke, re-rendering the Code view around it
export const Panel = memo(PanelView)
