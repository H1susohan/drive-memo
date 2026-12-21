import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';

interface Choice {
  label: string;
  value: string;
  hint?: string;
}

function mount<T>(build: (done: (v: T) => void) => preact.JSX.Element): Promise<T> {
  return new Promise((resolve) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const done = (v: T) => {
      render(null, host);
      host.remove();
      resolve(v);
    };
    render(build(done), host);
  });
}

function Shell(props: { title: string; children: preact.ComponentChildren; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div class="modal-backdrop" onClick={(e) => e.target === e.currentTarget && props.onClose()}>
      <div class="modal" role="dialog" aria-label={props.title}>
        <h3>{props.title}</h3>
        {props.children}
      </div>
    </div>
  );
}

export function askText(title: string, initial = '', okLabel = '확인'): Promise<string | null> {
  return mount<string | null>((done) => <TextDialog title={title} initial={initial} okLabel={okLabel} done={done} />);
}

function TextDialog(p: { title: string; initial: string; okLabel: string; done: (v: string | null) => void }) {
  const [v, setV] = useState(p.initial);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  return (
    <Shell title={p.title} onClose={() => p.done(null)}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          p.done(v.trim() ? v.trim() : null);
        }}
      >
        <input ref={ref} class="text-input" value={v} onInput={(e) => setV((e.target as HTMLInputElement).value)} />
        <div class="modal-actions">
          <button type="button" onClick={() => p.done(null)}>취소</button>
          <button type="submit" class="primary">{p.okLabel}</button>
        </div>
      </form>
    </Shell>
  );
}

export function confirmDialog(title: string, message: string, okLabel = '확인', danger = false): Promise<boolean> {
  return mount<boolean>((done) => (
    <Shell title={title} onClose={() => done(false)}>
      <p class="modal-msg">{message}</p>
      <div class="modal-actions">
        <button onClick={() => done(false)}>취소</button>
        <button class={danger ? 'danger' : 'primary'} onClick={() => done(true)}>
          {okLabel}
        </button>
      </div>
    </Shell>
  ));
}

export function chooseDialog(title: string, choices: Choice[]): Promise<string | null> {
  return mount<string | null>((done) => (
    <Shell title={title} onClose={() => done(null)}>
      <div class="choice-list">
        {choices.map((c) => (
          <button class="choice" onClick={() => done(c.value)}>
            <span>{c.label}</span>
            {c.hint && <small>{c.hint}</small>}
          </button>
        ))}
      </div>
      <div class="modal-actions">
        <button onClick={() => done(null)}>취소</button>
      </div>
    </Shell>
  ));
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;
export function toast(message: string, action?: { label: string; run: () => void | Promise<void> }) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = message;
  if (action) {
    const b = document.createElement('button');
    b.textContent = action.label;
    b.onclick = () => {
      el!.classList.remove('show');
      void action.run();
    };
    el.appendChild(b);
  }
  el.classList.toggle('has-action', !!action);
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el!.classList.remove('show'), action ? 8000 : 3000);
}
