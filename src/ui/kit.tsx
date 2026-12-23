import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { usePluginAction } from '@paperclipai/plugin-sdk/ui';
import { errorText, exact, money, API_EQUIVALENT_TIP } from './format.ts';

export const css = `
.up{display:grid;gap:16px;font-size:13px;min-width:0;max-width:1100px;padding:2px;color:var(--foreground)}.up *{box-sizing:border-box}
.up h2{font-size:18px;margin:0}.up h3{font-size:14px;font-weight:600;margin:0}.up p{margin:0}.up .muted{color:var(--muted-foreground)}.up .hint{color:var(--muted-foreground);font-size:12px}
.up button,.up select,.up input{font:inherit}.up :focus-visible{outline:2px solid var(--ring,#2563eb);outline-offset:2px}
.up .row{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}.up .spread{justify-content:space-between}
.up .btn{padding:6px 12px;min-height:30px;border:1px solid var(--border);border-radius:6px;background:transparent;color:var(--foreground);cursor:pointer}
.up .btn:hover:not(:disabled){background:var(--accent)}.up .btn.primary{background:var(--primary);color:var(--primary-foreground);border-color:var(--primary)}
.up .btn.primary:hover:not(:disabled){opacity:.9;background:var(--primary)}.up .btn:disabled{opacity:.5;cursor:not-allowed}
.up a:not(.btn){text-decoration:underline;text-underline-offset:2px;color:inherit}.up .link{appearance:none;border:0;background:none;padding:0;color:inherit;text-decoration:underline;cursor:pointer;text-align:left}
.up .field{display:grid;gap:4px;min-width:0}.up .field>label,.up legend{font-weight:600}
.up input[type=text],.up input[type=password],.up input[type=date],.up input[type=number],.up select{padding:5px 8px;min-height:30px;border:1px solid var(--border);border-radius:6px;background:var(--background);color:var(--foreground);max-width:100%;min-width:0}
.up fieldset{border:1px solid var(--border);border-radius:8px;padding:10px 12px;display:grid;gap:8px;margin:0;min-width:0}
.up .opt{display:flex;gap:8px;align-items:flex-start}.up .opt input{margin:2px 0 0}
.up .banner{border:1px solid var(--border);border-left-width:4px;border-radius:6px;padding:10px 12px;display:grid;gap:8px}
.up .banner.error{border-left-color:var(--destructive)}.up .banner.warn{border-left-color:#d97706}.up .banner.ok{border-left-color:#16a34a}.up .banner.info{border-left-color:#2563eb}
.up .card{border:1px solid var(--border);border-radius:10px;padding:14px 16px;display:grid;gap:10px;min-width:0}
.up .tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.up .tile{border:1px solid var(--border);border-radius:10px;padding:12px 14px;display:grid;gap:2px;align-content:start;min-width:0}.up .tile .big{font-size:24px;font-weight:650;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.up .tile.notional{border-top:3px solid #2563eb}.up .tile.billed{border-top:3px solid #d97706}.up .tile.unpriced{border-top:3px dashed var(--muted-foreground)}
.up .tabs{display:flex;gap:2px;border-bottom:1px solid var(--border);overflow-x:auto}
.up .tab{appearance:none;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--muted-foreground);padding:8px 12px;cursor:pointer;white-space:nowrap}
.up .tab[aria-selected=true]{color:var(--foreground);border-bottom-color:var(--primary);font-weight:600}
.up .scroll{overflow-x:auto;max-width:100%;min-width:0}
.up table{border-collapse:collapse;width:100%}.up th,.up td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--border);vertical-align:top}
.up th{font-weight:600;color:var(--muted-foreground);white-space:nowrap}.up .num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.up .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow-wrap:anywhere}
.up .chip{display:inline-block;padding:1px 8px;border-radius:999px;border:1px solid var(--border);font-size:12px;white-space:nowrap}
.up .chip.notional{border-color:#2563eb}.up .chip.billed{border-color:#d97706}.up .chip.warn{border-color:#d97706;border-style:dashed}.up .chip.ok{border-color:#16a34a}
.up dialog{position:fixed;inset:0;margin:auto;height:fit-content;border:1px solid var(--border);border-radius:12px;padding:0;width:min(640px,calc(100vw - 24px));max-height:calc(100vh - 32px);background:var(--background);color:var(--foreground)}
.up dialog::backdrop{background:rgba(0,0,0,.5)}.up .dialog-body{display:grid;gap:12px;padding:18px 20px}
.up .skeleton{height:14px;border-radius:4px;background:var(--accent,rgba(128,128,128,.2));animation:up-pulse 1.2s ease-in-out infinite}@keyframes up-pulse{50%{opacity:.4}}
@media (prefers-reduced-motion:reduce){.up .skeleton{animation:none}}
.up .sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.up progress{width:100%;height:10px}
.up ol.steps{list-style:none;margin:0;padding:0;display:grid;gap:12px}.up .stepno{display:inline-grid;place-items:center;width:22px;height:22px;border-radius:50%;border:1px solid var(--border);font-size:12px;font-weight:600;flex:none}
.up .stepno.done{background:#16a34a;border-color:#16a34a;color:#fff}
.up .setup{display:grid;gap:14px;max-width:720px;min-width:0}.up .card>.head{display:flex;justify-content:space-between;align-items:center;gap:8px 12px}
.up .card p,.up .card li{line-height:1.5}.up .card:focus{outline:none}.up .card:focus-visible{outline:2px solid var(--ring,#2563eb);outline-offset:2px}
.up .actions{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center}.up .note{color:var(--muted-foreground);font-size:12px;border-top:1px solid var(--border);padding-top:8px}
.up details.advanced{border:1px solid var(--border);border-radius:10px;padding:12px 16px;min-width:0}.up details.advanced>summary{cursor:pointer;font-weight:600}
.up details.advanced>div{display:grid;gap:18px;padding-top:12px}.up .item{display:grid;gap:6px;min-width:0}.up .item h4{font-size:13px;font-weight:600;margin:0}
.up .disclosure{display:grid;gap:6px}.up fieldset:disabled{opacity:.7}
@media (max-width:480px){.up .card .actions>.btn{width:100%}.up .card .actions{gap:10px}.up table.stack thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.up table.stack tr{display:block;padding:8px 0;border-bottom:1px solid var(--border)}.up table.stack th,.up table.stack td{display:block;border:0;padding:2px 0}}
.up .rates{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:8px}.up .rates input{width:100%}
`;

export function Root({ children, label }: { children: ReactNode; label?: string }) {
  return <section className="up" aria-label={label ?? 'Usage pricing'}><style>{css}</style>{children}</section>;
}
export const Btn = ({ children, onClick, primary, disabled, label, expanded }: { children: ReactNode; onClick: () => void; primary?: boolean; disabled?: boolean; label?: string; expanded?: boolean }) =>
  <button type="button" className={`btn${primary ? ' primary' : ''}`} onClick={onClick} disabled={disabled} aria-label={label} aria-expanded={expanded}>{children}</button>;
export const LinkBtn = ({ children, onClick, disabled, expanded, label }: { children: ReactNode; onClick: () => void; disabled?: boolean; expanded?: boolean; label?: string }) =>
  <button type="button" className="link" onClick={onClick} disabled={disabled} aria-expanded={expanded} aria-label={label}>{children}</button>;

export type Chip = 'Working' | 'Optional' | 'Connected' | 'Needs attention' | 'Loading';
/** A setup card. The state is always written out, never shown by colour alone. */
export function Card({ id, title, chip, busy, children }: { id: string; title: string; chip: Chip; busy?: boolean; children: ReactNode }) {
  const tone = chip === 'Working' || chip === 'Connected' ? 'ok' : chip === 'Needs attention' ? 'warn' : '';
  return (
    <section className="card" id={id} tabIndex={-1} aria-labelledby={`${id}-title`} aria-busy={busy || undefined}>
      <div className="head"><h3 id={`${id}-title`}>{title}</h3><span className={`chip ${tone}`}>{(chip === 'Working' || chip === 'Connected') && <span aria-hidden="true">✓ </span>}{chip}</span></div>
      {children}
    </section>
  );
}
export const Banner = ({ tone, children }: { tone: 'error' | 'warn' | 'ok' | 'info'; children: ReactNode }) =>
  <div className={`banner ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>{children}</div>;
export const Money = ({ cents }: { cents: string | null }) => <span title={cents === null ? 'No price known' : exact(cents)}>{money(cents)}</span>;
export const ApiEquivalent = () => <abbr title={API_EQUIVALENT_TIP} tabIndex={0}>API-equivalent</abbr>;
export const Skeleton = ({ rows = 4 }: { rows?: number }) => (
  <div aria-busy="true" style={{ display: 'grid', gap: 10 }}><span className="sr" role="status">Loading</span>{Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton" style={{ width: `${90 - (i % 3) * 18}%` }} />)}</div>
);
export const ErrorBox = ({ error, retry }: { error: unknown; retry?: () => void }) => {
  const e = errorText(error);
  return <Banner tone="error"><span>{e.message}{e.code && <span className="hint"> Error code: {e.code}</span>}</span>{retry && <div><Btn onClick={retry}>Try again</Btn></div>}</Banner>;
};

/** Runs a worker action or any async step with a busy flag and a safe error. */
export function useRun() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true); setError(null);
    try { return await fn(); } catch (e) { setError(e); return undefined; } finally { setBusy(false); }
  };
  return { busy, error, run, setError };
}

export function useCanManage(companyId: string | null): boolean {
  const whoami = usePluginAction('whoami');
  const [can, setCan] = useState(false);
  useEffect(() => {
    let live = true;
    if (companyId) whoami({ companyId }).then((r) => { if (live) setCan(!!(r as { canManage?: boolean }).canManage); }).catch(() => {});
    return () => { live = false; };
  }, [companyId]);
  return can;
}

/** A native modal dialog: focus is kept inside and Escape closes it. */
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => { d?.close(); opener?.focus?.(); };
  }, []);
  return (
    <dialog ref={ref} aria-labelledby={id} onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <div className="dialog-body"><div className="row spread"><h3 id={id}>{title}</h3><Btn onClick={onClose} label="Close">Close</Btn></div>{children}</div>
    </dialog>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange, idBase }: { tabs: [T, string][]; value: T; onChange: (t: T) => void; idBase: string }) {
  const move = (e: React.KeyboardEvent, i: number) => {
    const next = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null;
    if (next === null) return;
    e.preventDefault();
    const [id] = tabs[(next + tabs.length) % tabs.length]!;
    onChange(id);
    document.getElementById(`${idBase}-tab-${id}`)?.focus();
  };
  return (
    <div className="tabs" role="tablist">
      {tabs.map(([id, label], i) => (
        <button key={id} id={`${idBase}-tab-${id}`} type="button" role="tab" className="tab" aria-selected={value === id} aria-controls={`${idBase}-panel`} tabIndex={value === id ? 0 : -1} onClick={() => onChange(id)} onKeyDown={(e) => move(e, i)}>{label}</button>
      ))}
    </div>
  );
}
